// The blend: merge every contributor's songs into one play order.
//
//  - Songs are deduped across libraries by title + main artist, and each song remembers
//    who it came from ("owners"). A song two friends both have is a "shared" song.
//  - Each contributor gets an equal share of the rounds (round-robin over per-person
//    shuffled buckets), so someone with 3,000 liked songs doesn't drown out someone with 40.
//  - With preferShared, songs found in 2+ libraries go first (up to maxShared of them).
import { shuffle, weightedShuffle, withReturning, norm } from './util.js';

const RECENT_SONGS = 30; // artists among the last songs heard wait their turn (see pickBalanced)
const JUST_HEARD = 20; // when a whole list starts again, each player's last songs heard wait (at most a third of their list)
const POOL_SIZE = 50; // songs per contributor a game draws from first (see pickBalanced)

const artistOf = (e) => norm(e.artists?.[0] || '');

/**
 * Choose the songs for a game so every contributor gets an equal share of the rounds,
 * whatever the size of their library (2000 songs vs 70 → 5 rounds each out of 10).
 *
 *  - quotas: rounds ÷ contributors each; the leftover rounds go to the contributors who got the
 *    fewest in the games before (`owed`), at random among equals: in games of 1 song with a friend,
 *    each has every other one. Left to chance alone, one of them could be out for ten games
 *  - each contributor's songs are drawn at random from their own library, songs only they have
 *    first; a song two people share counts for whoever it was drawn for
 *  - preferShared: songs in common are drawn first instead, but at most 20% of the game
 *  - a contributor keeps their share: only one without enough different playable songs for this
 *    game (3 songs for 5 rounds, or none that can be played) hands the missing rounds to the others.
 *    That's `runOut` 'fill'; with 'stop' the missing rounds aren't played, and with 'loop' their
 *    own songs come back, all of them in a new random order each time around
 *  - the result is shuffled, so rounds don't come grouped by person; with preferShared, the songs
 *    in common (up to the cap) open the game, in random order, and the rest follows shuffled
 *  - songs in `avoid` (already played in this room; a Map key → times played, or a Set) come after
 *    the contributor's unplayed ones. Once those run out, their songs are reshuffled and come back:
 *    the least played first, at random among those played as often, so each song comes back once
 *    before any comes back twice (a new round of their whole list). The ones heard last wait behind
 *    the others, so the end of a game doesn't open the next one; never more than a third of the
 *    list, or a short one would always come back in the same groups of songs
 *  - songs in `keep` (the ones players let come back) don't wait once played: they come up as often
 *    as any song of the whole list would (1 in 10 for a list of 10), never more: put with the
 *    unplayed ones, they'd come up every game as soon as those run out
 *  - artists heard lately (the last ones in `avoid`, when it's a Map) come after the others
 *  - a song read from a sample of a long list weighs as much as the songs it stands for (`odds`):
 *    every song of a library has the same chance, whatever list it's in
 *  - the pool changes from game to game: a contributor's rounds come from the first POOL_SIZE songs
 *    of their line (further only if those run out), and the songs of the last game's pool
 *    (`lastPool`) wait behind the others, even the ones that weren't heard
 *  - one song per artist per game, as long as other artists are left (a second song by the same
 *    artist still beats a song already played in an earlier game). An artist with a big part of the
 *    songs left to hear gets that part of the rounds instead (30 songs out of 150: 2 rounds out of
 *    10) and doesn't wait for having been heard lately: held back, their songs would pile up and
 *    fill whole games once the others run out
 *
 * @param {{playerId: string, tracks: object[]}[]} contribs
 * @param {{want: number, preferShared?: boolean, isPlayable: (t) => Promise<object|null>,
 *          onProgress?: (n: number) => void, maxAttempts?: number, lastPool?: Set<string>,
 *          owed?: Map<string, number>, runOut?: 'fill'|'stop'|'loop'}} opts owed: playerId → rounds still due, kept up to date here
 * @returns {Promise<{picked: object[], pool: object[], gamePool: Set<string>, short: object[]}>} pool:
 *          every song read; gamePool: the keys of this game's pool, to pass as `lastPool` to the next
 *          one; short: who hadn't enough songs, [{ id, found, missing }]
 */
export async function pickBalanced(contribs, { want, preferShared = false, isPlayable, onProgress = () => {}, maxAttempts = 400, avoid = new Set(), keep = new Set(), lastPool = new Set(), owed = new Map(), runOut = 'fill' }) {
  const { pool } = blend(contribs, { preferShared: false });
  const ids = contribs.map((c) => c.playerId);
  const quota = new Map(ids.map((id) => [id, Math.floor(want / ids.length)]));
  const due = (id) => owed.get(id) || 0;
  for (const id of shuffle(ids).sort((a, b) => due(b) - due(a)).slice(0, want % ids.length)) quota.set(id, quota.get(id) + 1);
  // Only the rounding counts, not rounds lost by a list too short: it stays under one round or so.
  for (const id of ids) owed.set(id, Number((due(id) + want / ids.length - quota.get(id)).toFixed(6)));

  const maxShared = preferShared ? Math.max(1, Math.round(want / 5)) : 0;
  // Each contributor's line of songs: the ones not played in this room yet, then the played ones,
  // reshuffled, the least played first.
  const returns = (e) => avoid.has(e.key) && keep.has(e.key);
  const played = (e) => avoid.has(e.key) && !keep.has(e.key);
  const recent = new Set(avoid instanceof Map ? [...avoid.keys()].slice(-RECENT_SONGS).map((key) => key.split('|').pop()) : []);
  const lately = (e) => recent.has(artistOf(e));
  const heardAt = new Map([...avoid.keys()].map((key, i) => [key, i])); // the last heard at the end
  // Fewest plays first; among songs played as often, the shuffled order stands (random).
  const times = (e) => (avoid instanceof Map ? avoid.get(e.key) : 1) || 1;
  const plays = (e) => (played(e) ? times(e) : 0); // 0: not waiting (never heard, or let come back)
  // What each artist's part of everyone's songs comes to in rounds: first in the songs left before
  // a contributor's whole list starts again, then (for the rounds after that) in the whole list.
  // Added up over the contributors: an artist they all have a lot of gets rounds from each.
  const roundsOf = new Map();
  const addRounds = (list, rounds) => {
    for (const e of list) roundsOf.set(artistOf(e), (roundsOf.get(artistOf(e)) || 0) + rounds / list.length);
  };
  const lines = ids.map((id) => {
    const drawn = weightedShuffle(pool.filter((e) => e.owners.includes(id)), (e) => e.odds[id]);
    const waiting = drawn.filter((e) => !returns(e));
    const lowest = waiting.reduce((min, e) => Math.min(min, plays(e)), Infinity);
    const left = waiting.filter((e) => plays(e) === lowest);
    const fromLeft = Math.min(quota.get(id), left.length);
    addRounds(left, fromLeft);
    addRounds(waiting, quota.get(id) - fromLeft);
    return { id, drawn, waiting };
  });
  const waits = (e) => lately(e) && roundsOf.get(artistOf(e)) < 1;
  const queues = new Map();
  for (const { id, drawn, waiting } of lines) {
    const common = waiting.filter((e) => e.owners.length > 1);
    const own = waiting.filter((e) => e.owners.length === 1);
    // Default: your rounds use songs only you have; songs in common only once those run out.
    const ordered = preferShared ? [...common, ...own] : [...own, ...common];
    const heard = ordered.filter(played);
    const wait = Math.min(JUST_HEARD, Math.floor(drawn.length / 3));
    const justHeard = new Set(wait ? [...heard].sort((a, b) => heardAt.get(a.key) - heardAt.get(b.key)).slice(-wait) : []);
    const again = heard.sort((a, b) => times(a) - times(b) || justHeard.has(a) - justHeard.has(b));
    // Artists heard lately after the others, but songs in common still after the player's own.
    const fresh = (preferShared ? [common, own] : [own, common]).flatMap((list) => {
      const unheard = list.filter((e) => !played(e));
      // Among each, the songs that weren't in the last game's pool come first.
      return [unheard.filter((e) => !waits(e)), unheard.filter(waits)].flatMap((group) => [
        ...group.filter((e) => !lastPool.has(e.key)),
        ...group.filter((e) => lastPool.has(e.key)),
      ]);
    });
    queues.set(id, withReturning(drawn, [...fresh, ...again], returns));
  }
  const gamePool = new Set([...queues.values()].flatMap((q) => q.slice(0, POOL_SIZE).map((e) => e.key)));

  const used = new Set();
  const artists = new Map(); // artists already in this game → how many songs
  const countArtist = (e, n) => artists.set(artistOf(e), (artists.get(artistOf(e)) || 0) + n);
  // Has this artist had their rounds? One, or more for a big part of the songs.
  const artistFull = (e) => (artists.get(artistOf(e)) || 0) >= Math.max(1, Math.round(roundsOf.get(artistOf(e)) || 0));
  const picked = [];
  // Put a song back in line, after the fresh songs but before the ones played in earlier games
  // (or, for a song played before, before the ones played more often).
  const requeue = (q, e) => {
    const at = q.findIndex((x) => plays(x) > plays(e));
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
        const other = (x) => !used.has(x.key) && !artistFull(x) && plays(x) <= plays(e);
        if (!e.artistOk && artistFull(e) && q.some(other)) {
          requeue(q, { ...e, artistOk: true });
          continue;
        }
        if (e.owners.length > 1) sharedRoom--;
        used.add(e.key);
        countArtist(e, 1);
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
          countArtist(chunk[k], -1);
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
  const short = [];
  for (const id of shuffle(ids)) {
    const found = await draw(id, quota.get(id));
    if (found < quota.get(id)) short.push({ id, found, missing: quota.get(id) - found });
  }
  // 'loop': each of them gets a line, their songs in the order they'll be played, over and over.
  const loops = new Map();
  for (const s of short) {
    if (runOut === 'stop') continue;
    const own = picked.filter((e) => e.drawnFor === s.id);
    // All their songs were drawn for someone else who has them too: those.
    const songs = own.length ? own : picked.filter((e) => e.owners.includes(s.id)).map((e) => ({ ...e, drawnFor: s.id }));
    if (runOut !== 'loop' || !songs.length) {
      missing += s.missing;
      continue;
    }
    const line = [...own];
    let round = songs;
    const apart = songs.length > 1 ? Math.max(1, Math.floor(songs.length / 3)) : 0;
    while (line.length < quota.get(s.id)) {
      // A new order, where the last ones heard aren't the first to come back.
      const lastOnes = new Set(round.slice(round.length - apart).map((e) => e.key));
      const next = shuffle(songs);
      round = [...next.filter((e) => !lastOnes.has(e.key)), ...next.filter((e) => lastOnes.has(e.key))].map((e) => ({ ...e }));
      line.push(...round.slice(0, quota.get(s.id) - line.length));
    }
    picked.push(...line.slice(own.length));
    loops.set(s.id, line);
  }
  // Shuffled with the others' songs, each line stays in its order: a song can't meet itself.
  const inLine = (list) => {
    for (const [id, line] of loops) {
      const next = line.filter((e) => list.includes(e));
      list = list.map((e) => (next.includes(e) ? null : e));
      list = list.map((e) => e || (next.length ? next.shift() : e));
    }
    return list;
  };
  // Someone hasn't enough different playable songs for their share: the others take the rest.
  while (missing > 0 && attempts < maxAttempts) {
    const able = shuffle(ids.filter((id) => queues.get(id).some((e) => !used.has(e.key))));
    if (!able.length) break;
    for (const id of able) {
      if (!missing) break;
      missing -= await draw(id, 1);
    }
  }
  if (!preferShared) return { picked: inLine(shuffle(picked)), pool, gamePool, short };
  // "In common first": the songs in common open the game (any beyond the cap, used only because
  // a library ran out, are mixed in with the rest).
  const opening = shuffle(picked.filter((e) => e.owners.length > 1)).slice(0, maxShared);
  const rest = picked.filter((e) => !opening.includes(e));
  return { picked: [...opening, ...inLine(shuffle(rest))], pool, gamePool, short };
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
