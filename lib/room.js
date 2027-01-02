// One multiplayer room: lobby -> loading (fetch + blend + find clips) -> playing -> final.
// The server is the single source of truth; every change is pushed to each player as a
// personalised `room:state` snapshot (it includes that player's own answer).
import { pickBalanced } from './blend.js';
import { spotifyPause } from './spotify.js';
import { resolvePreview, freshPreview, chartTracks, parseDeezerLink, deezerProfile, deezerCollection, deezerCollectionTracks, artistTracks, lookupSpotifyIdsPublicly, deezerPages, deezerTrack } from './deezer.js';
import { LibraryIndex } from './libindex.js';
import { shuffle, norm, cleanTitle, sleep, extractTrackIds, spotifyPlaylistId, spotifyPlaylistIds, sameArtist, baseTitle, romajiKey, trackKey, withoutFeat, withReturning, random } from './util.js';
import { markHeard } from './history.js';
import { LOCAL_MAX } from './localsongs.js';
import { isJapanese, toEnglish, knownEnglish, romanizeTitle, plainRomaji } from './names.js';
import { EMOJIS } from './emoji.js';

const MARKS_MAX = 2000; // songs a player can leave out, and as many they can let come back
const DEEZER_PICKS_MAX = 30; // Deezer lists a player can pick
const DEEZER_SONGS_MAX = 200; // single Deezer songs a player can add
const SPOT_LISTS_MAX = 30; // Spotify playlists a player can add by link
const DEEZER_LISTS_MAX = 100; // a Deezer profile's lists shown to pick from
const DEEZER = { parseLink: parseDeezerLink, profile: deezerProfile, collection: deezerCollection, tracks: deezerCollectionTracks, artistTracks, pages: deezerPages, track: deezerTrack };
// Pause between library pages read in the background (ms). Only Deezer lists are read in the
// background (see checkLiked for Spotify).
const INDEX_PACE = { deezer: 300 };

const FAST = process.env.EARWORM_FAST_TIMERS === '1'; // used by the test suite
export const COUNTDOWN_MS = FAST ? 300 : 3000;
// Most network delay taken off an answer time (a player's one-way lag, measured by the server).
export const MAX_LAG_CREDIT_MS = 400;
export const REVEAL_MS = FAST ? 400 : 6000;
const CLIP_MS = 30_000; // length of the 30-second clips
export const ROUND_OPTIONS = [5, 10, 15, 20]; // quick picks; the host can also type any number up to MAX_ROUNDS
export const MAX_ROUNDS = 50;
export const TIME_OPTIONS = [10, 15, 20, 30];
// A right answer scores POINTS_MAX at once, falling evenly to POINTS_MIN at the last second.
export const POINTS_MAX = 1000;
export const POINTS_MIN = 350;
// How many answers each round offers (the right one plus wrong ones), picked by the host.
export const CHOICE_OPTIONS = [2, 4, 6];
// Speed round: each song is heard for this many seconds, SPEED_PLAYS times with SPEED_GAP_MS of
// silence in between, then in full at the reveal (0 = off, the normal game).
export const SPEED_OPTIONS = [1, 3, 5];
export const SPEED_PLAYS = 2;
export const SPEED_GAP_MS = 1000;
// Reactions: every song offers REACTIONS_SHOWN of these, picked at random (the same ones for
// everyone), with a name for screen readers. Only those can be sent: once you've answered, and
// at the reveal. Everyone sees them, also players still guessing.
export const REACTION_POOL = EMOJIS; // every emoji Windows can draw (lib/emoji.js)
export const REACTIONS_SHOWN = 8;
// The room's chat: messages kept for players who join later, and the longest message.
export const CHAT_KEEP = 100;
export const CHAT_MAX = 300;
const CHARTS_ID = 'charts';
const JUST_HEARD = 10; // the last songs heard still wait when a list is mixed again (see mixAgain)
const USED_LISTS_MAX = 300; // lists remembered per player as already played with (see noteLists)
const PASTE_MAX = 3000; // song links kept per player
const PASTE_SAMPLE = 20; // songs looked up per player (more than any game needs from one person)
const READ_TIMEOUT_MS = 15_000; // per playlist / source when a game starts
/** How many "Best of the game" awards the end screen shows. */
export const BEST_OF_SHOWN = 3;
/** How many "Best of the night" awards the champion window shows (from every round of the night). */
export const NIGHT_BEST_OF_SHOWN = 6;
/** The most rounds a night keeps for its "Best of" (the oldest go first). */
const NIGHT_ROUNDS_KEPT = 600;

/** A player's Spotify picks when they have none (guests, or logged out). */
const noSources = () => ({ liked: false, likedTotal: 0, playlists: [] });
/** A Deezer list's address among a player's lists: a playlist, an album and an artist can have the same number. */
const dzKeyOf = (x) => `deezer:${x.kind || 'playlist'}:${x.id}`;
/** A song key a player can leave out. */
const validKey = (key) => typeof key === 'string' && !!key && key.length <= 400;

function explainProblem(e) {
  if (e?.status === 429) return 'Spotify says too many requests right now, try again in a minute';
  if (e?.status === 403) return 'Spotify refused access to it';
  if (e?.status === 404) return 'not found';
  if (e?.status === 401) return 'Spotify login expired';
  return e?.message || 'unknown error';
}

/**
 * The end of the game's "Best of": a few highlights from every round's answers. Each is
 * { key, icon, title, who: [{ id, name }], detail, image? }, and only the ones the game supports
 * (e.g. no "longest streak" if nobody got two in a row).
 */
export function bestOf(rounds, nameOf) {
  const played = rounds.filter((r) => r.results);
  if (!played.length) return [];
  const out = [];
  const person = (id) => ({ id, name: nameOf(id) });
  const song = (r) => `“${r.track.title}” by ${r.track.artists[0]}`;
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const ids = [...new Set(played.flatMap((r) => [...r.results.map((a) => a.id), ...(r.missed || [])]))];

  // ⚡ Fastest right answer of the game.
  let fastest = null;
  for (const r of played) for (const a of r.results) if (a.correct && (!fastest || a.ms < fastest.a.ms)) fastest = { a, r };
  if (fastest) out.push({ key: 'fastest', icon: '⚡', title: 'Fastest answer', who: [person(fastest.a.id)], detail: `${s(fastest.a.ms)} on ${song(fastest.r)}`, image: fastest.r.track.image || null });

  // 🔥 Longest run of right answers in a row (2 or more).
  const streaks = ids.map((id) => {
    let best = 0;
    let cur = 0;
    for (const r of played) {
      cur = r.results.find((a) => a.id === id)?.correct ? cur + 1 : 0;
      best = Math.max(best, cur);
    }
    return { id, best };
  });
  const topStreak = Math.max(0, ...streaks.map((x) => x.best));
  if (topStreak >= 2) out.push({ key: 'streak', icon: '🔥', title: 'Longest streak', who: streaks.filter((x) => x.best === topStreak).map((x) => person(x.id)), detail: `${topStreak} right in a row` });

  // 🥇 First right answer the most often (with 2+ players, 2+ times).
  if (ids.length > 1) {
    const firsts = new Map();
    for (const r of played) {
      const first = r.results.filter((a) => a.correct).sort((a, b) => a.ms - b.ms)[0];
      if (first) firsts.set(first.id, (firsts.get(first.id) || 0) + 1);
    }
    const most = Math.max(0, ...firsts.values());
    if (most >= 2) out.push({ key: 'buzzer', icon: '🥇', title: 'Quickest on the buzzer', who: [...firsts].filter(([, n]) => n === most).map(([id]) => person(id)), detail: `first right answer ${most} times` });
  }

  // 🎯 Most right answers.
  const rights = ids.map((id) => ({ id, n: played.filter((r) => r.results.find((a) => a.id === id)?.correct).length }));
  const mostRight = Math.max(0, ...rights.map((x) => x.n));
  if (mostRight >= 2) out.push({ key: 'sharpest', icon: '🎯', title: 'Sharpest ear', who: rights.filter((x) => x.n === mostRight).map((x) => person(x.id)), detail: `${mostRight} of ${played.length} right` });

  // 🎵 Easiest song: the most right answers, then the fastest on average (2+ players right).
  const rightOn = (r) => r.results.filter((a) => a.correct);
  const avg = (list) => list.reduce((t, a) => t + a.ms, 0) / list.length;
  const easy = played.filter((r) => rightOn(r).length >= 2).sort((a, b) => rightOn(b).length - rightOn(a).length || avg(rightOn(a)) - avg(rightOn(b)))[0];
  if (easy) out.push({ key: 'easiest', icon: '🎵', title: 'Easiest song', who: [], detail: `${song(easy)}: ${rightOn(easy).length} right, ${s(avg(rightOn(easy)))} on average`, image: easy.track.image || null });

  // 🧩 Hardest song: nobody (or the fewest) got it, when someone answered.
  if (ids.length > 1) {
    const hard = [...played].sort((a, b) => rightOn(a).length / Math.max(1, a.results.length) - rightOn(b).length / Math.max(1, b.results.length))[0];
    if (hard && rightOn(hard).length < ids.length) {
      const n = rightOn(hard).length;
      out.push({ key: 'hardest', icon: '🧩', title: 'Hardest song', who: [], detail: `${song(hard)}: ${n ? `only ${rightOn(hard).map((a) => nameOf(a.id)).join(', ')} got it` : 'nobody got it'}`, image: hard.track.image || null });
    }
  }

  // 📚 Trickiest library: whose songs the others got right the least (2+ songs each, 2+ libraries).
  const libs = new Map();
  for (const r of played) {
    for (const owner of r.owners || []) {
      const others = r.results.filter((a) => !(r.owners || []).includes(a.id));
      if (!others.length) continue;
      const x = libs.get(owner) || { songs: 0, tries: 0, right: 0 };
      x.songs++;
      x.tries += others.length;
      x.right += others.filter((a) => a.correct).length;
      libs.set(owner, x);
    }
  }
  const fair = [...libs].filter(([, x]) => x.songs >= 2);
  if (fair.length >= 2) {
    const [owner, x] = fair.sort(([, a], [, b]) => a.right / a.tries - b.right / b.tries)[0];
    out.push({ key: 'library', icon: '📚', title: 'Trickiest library', who: [person(owner)], detail: `the others got ${Math.round((100 * x.right) / x.tries)}% of their songs` });
  }

  const many = ids.length > 1;
  const answerOf = (r, id) => r.results.find((a) => a.id === id);
  const top = (list, value, min = -Infinity) => {
    const best = Math.max(-Infinity, ...list.map(value));
    return best >= min && best > -Infinity ? list.filter((x) => value(x) === best) : [];
  };
  const isOwn = (r, id) => (r.owners || []).includes(id);
  const nth = (n) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

  // ⏱️ Fastest on average (2+ right answers each).
  if (many) {
    const avgs = ids.map((id) => ({ id, list: played.map((r) => answerOf(r, id)).filter((a) => a?.correct) })).filter((x) => x.list.length >= 2);
    if (avgs.length >= 2) {
      const best = top(avgs, (x) => -Math.round(avg(x.list) / 100));
      out.push({ key: 'average', icon: '⏱️', title: 'Fastest on average', who: best.map((x) => person(x.id)), detail: `${s(avg(best[0].list))} per right answer` });
    }
  }

  // ⏰ Last-second save: the slowest right answer (3 s or more).
  let late = null;
  for (const r of played) for (const a of r.results) if (a.correct && a.ms >= 3000 && (!late || a.ms > late.a.ms)) late = { a, r };
  if (late) out.push({ key: 'lastsecond', icon: '⏰', title: 'Last-second save', who: [person(late.a.id)], detail: `right at ${s(late.a.ms)} on ${song(late.r)}`, image: late.r.track.image || null });

  // 🙈 Too quick on the trigger: the fastest wrong answer.
  let rash = null;
  for (const r of played) for (const a of r.results) if (!a.correct && (!rash || a.ms < rash.a.ms)) rash = { a, r };
  if (rash) out.push({ key: 'trigger', icon: '🙈', title: 'Too quick on the trigger', who: [person(rash.a.id)], detail: `wrong in ${s(rash.a.ms)} on ${song(rash.r)}` });

  // 🤦 Own goal: missed a song from their own library.
  const ownMiss = ids.map((id) => ({ id, list: played.filter((r) => isOwn(r, id) && !answerOf(r, id)?.correct) }));
  const goals = top(ownMiss, (x) => x.list.length, 1);
  if (goals.length) {
    const n = goals[0].list.length;
    out.push({ key: 'owngoal', icon: '🤦', title: 'Own goal', who: goals.map((x) => person(x.id)), detail: n === 1 ? `missed their own ${song(goals[0].list[0])}` : `missed ${n} of their own songs`, image: n === 1 && goals.length === 1 ? goals[0].list[0].track.image || null : null });
  }

  // 💿 Knows their library: the most of their own songs right (2+).
  const ownRight = ids.map((id) => ({ id, n: played.filter((r) => isOwn(r, id) && answerOf(r, id)?.correct).length, of: played.filter((r) => isOwn(r, id)).length }));
  const fans = top(ownRight, (x) => x.n, 2);
  if (fans.length) out.push({ key: 'ownfan', icon: '💿', title: 'Knows their library', who: fans.map((x) => person(x.id)), detail: fans.length === 1 ? `${fans[0].n} of their ${fans[0].of} songs right` : `${fans[0].n} of their own songs right each` });

  // 🔮 Mind reader: the best at the other players' songs (3+ tries).
  if (many) {
    const reads = ids.map((id) => {
      const theirs = played.filter((r) => (r.owners || []).some((o) => o !== id && ids.includes(o)) && !isOwn(r, id));
      return { id, tries: theirs.length, right: theirs.filter((r) => answerOf(r, id)?.correct).length };
    }).filter((x) => x.tries >= 3 && x.right > 0);
    const best = top(reads, (x) => Math.round((100 * x.right) / x.tries));
    if (best.length) out.push({ key: 'mindreader', icon: '🔮', title: 'Mind reader', who: best.map((x) => person(x.id)), detail: `${Math.round((100 * best[0].right) / best[0].tries)}% of the others’ songs right` });
  }

  // 📈 Comeback: the biggest climb in the ranking from halfway to the end (4+ songs).
  if (many && played.length >= 4) {
    const totals = (upTo) => new Map(ids.map((id) => [id, played.slice(0, upTo).reduce((t, r) => t + (answerOf(r, id)?.points || 0), 0)]));
    const rankIn = (m, id) => 1 + [...m.values()].filter((v) => v > m.get(id)).length;
    const half = totals(Math.floor(played.length / 2));
    const end = totals(played.length);
    const climbs = ids.map((id) => ({ id, from: rankIn(half, id), to: rankIn(end, id) }));
    const best = top(climbs, (x) => x.from - x.to, 1);
    if (best.length) out.push({ key: 'comeback', icon: '📈', title: 'Comeback', who: best.map((x) => person(x.id)), detail: best.length === 1 ? `from ${nth(best[0].from)} at halfway to ${nth(best[0].to)}` : `${best[0].from - best[0].to} places up since halfway` });
  }

  // 🏁 Strong finish: the most points in the last 3 songs (5+ songs).
  if (many && played.length >= 5) {
    const last = played.slice(-3);
    const fin = ids.map((id) => ({ id, pts: last.reduce((t, r) => t + (answerOf(r, id)?.points || 0), 0) }));
    const best = top(fin, (x) => x.pts, 1);
    if (best.length) out.push({ key: 'finish', icon: '🏁', title: 'Strong finish', who: best.map((x) => person(x.id)), detail: `${best[0].pts.toLocaleString('en')} points in the last 3 songs` });
  }

  // 🎭 Red herring: the wrong answer that fooled the most players (2+).
  let herring = null;
  for (const r of played) {
    for (const c of r.choices || []) {
      if (c.correct) continue;
      const fooled = r.results.filter((a) => a.choiceId === c.id);
      if (fooled.length >= 2 && (!herring || fooled.length > herring.fooled.length)) herring = { r, c, fooled };
    }
  }
  if (herring) out.push({ key: 'herring', icon: '🎭', title: 'Red herring', who: herring.fooled.map((a) => person(a.id)), detail: `fell for “${herring.c.title}” on ${song(herring.r)}` });

  // 🤷 Split decision: the song with the most different answers (3+).
  const split = top(played, (r) => new Set(r.results.map((a) => a.choiceId).filter(Boolean)).size, 3)[0];
  if (split) out.push({ key: 'split', icon: '🤷', title: 'Split decision', who: [], detail: `${song(split)}: ${new Set(split.results.map((a) => a.choiceId)).size} different answers`, image: split.track.image || null });

  // 👯 Great minds: the two players who picked the same answer the most (3+ times).
  if (ids.length >= 3) {
    let twins = null;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const n = played.filter((r) => { const x = answerOf(r, ids[i]); const y = answerOf(r, ids[j]); return x?.choiceId && x.choiceId === y?.choiceId; }).length;
        if (n >= 3 && (!twins || n > twins.n)) twins = { pair: [ids[i], ids[j]], n };
      }
    }
    if (twins) out.push({ key: 'twins', icon: '👯', title: 'Great minds', who: twins.pair.map(person), detail: `the same answer ${twins.n} times` });
  }

  // 🤝 Common ground: the song in the most players' libraries (2+).
  const shared = top(played, (r) => (r.owners || []).filter((o) => ids.includes(o)).length, 2)[0];
  if (shared) {
    const owners = (shared.owners || []).filter((o) => ids.includes(o));
    out.push({ key: 'common', icon: '🤝', title: 'Common ground', who: owners.map(person), detail: `${owners.length === 2 ? 'both' : `all ${owners.length}`} have ${song(shared)}`, image: shared.track.image || null });
  }

  // 💤 Still listening…: the most songs without answering (2+).
  const quiet = ids.map((id) => ({ id, n: played.filter((r) => (r.missed || []).includes(id)).length }));
  const sleepy = top(quiet, (x) => x.n, 2);
  if (sleepy.length) out.push({ key: 'silent', icon: '💤', title: 'Still listening…', who: sleepy.map((x) => person(x.id)), detail: `${sleepy[0].n} songs without an answer` });

  // In random order: the end screen shows the first few, so each game brings different ones.
  return shuffle(out);
}

/**
 * "Only the artists they have in common" (an option): the artists every answer shares, the same
 * line on each, so a featured artist on one answer gives nothing away. Nothing shared: each
 * answer's main artist only. → one list of names per answer.
 */
const artistsOf = (c) => c.artists || String(c.artist || '').split(', ').filter(Boolean);
export function sharedArtists(choices) {
  const lists = choices.map(artistsOf);
  const common = (lists[0] || []).filter((a) => lists.every((l) => l.some((b) => sameArtist(a, b))));
  return lists.map((l) => (common.length ? common : l.slice(0, 1)));
}

export { withoutFeat }; // used by the option above: "Song ft. Someone" → "Song"

/**
 * The choices (4 by default): the answer plus wrong answers, as close to it as possible.
 *  1. songs from the same album, from anyone's library
 *  2. songs by the same artist, from anyone's library
 *  3. songs by the same artist that nobody has (the artist's popular songs on Deezer)
 *  4. an artist with only a few songs: the songs near it on Deezer (same series, same album)
 *  5. anything else, only to fill up
 */
export function makeChoices(answer, pool, artistSongs = [], count = 4) {
  const titles = new Set([baseTitle(answer.title)]); // "Pilé" and "Pilé (Gospel)" count as one song
  const romaji = answer.romaji ? romajiKey(answer.romaji) : null; // "共犯" and Deezer's "Kyohan" too
  const byArtist = (x) => sameArtist(x.artists?.[0], answer.artists[0]);
  const sameAlbum = (x) => byArtist(x) && answer.album && norm(x.album) === norm(answer.album);
  const others = pool.filter((x) => x.key !== answer.key);
  const tiers = [
    others.filter(sameAlbum),
    others.filter((x) => byArtist(x) && !sameAlbum(x)),
    // same artist by construction: shown with exactly the answer's artist name, so no wrong
    // answer stands out by a different spelling
    artistSongs.filter((x) => x.key !== answer.key && !x.near).map((x) => ({ ...x, artists: [answer.artists[0]] })),
    // an artist with only a few songs: the songs near it on Deezer (same series, same album), under their own artists
    artistSongs.filter((x) => x.near && !sameArtist(x.artists[0], answer.artists[0])),
    others.filter((x) => !byArtist(x)),
  ];
  const picks = [];
  for (const tier of tiers) {
    for (const x of shuffle(tier)) {
      if (picks.length >= count - 1) break;
      const t = baseTitle(x.title);
      if (!t || titles.has(t) || (romaji && romajiKey(x.title) === romaji)) continue; // no duplicates, no other version of the answer
      picks.push(x);
      titles.add(t);
    }
  }
  return shuffle([answer, ...picks]).map((x, i) => ({
    id: 'abcdef'[i],
    title: cleanTitle(x.title) || x.title,
    artist: x.artists.join(', '),
    artists: x.artists,
    correct: x.key === answer.key,
  }));
}

/** A song from a player's own file (as stored: clip and cover ids, title, artist, album) → a track. */
export const localTrack = (x) => ({
  key: trackKey(x.title, x.artist),
  title: x.title,
  artists: [x.artist],
  album: x.album || null,
  image: x.cover ? `/media/${x.cover}.jpg` : null,
  preview: `/media/${x.clip}.wav`, // served by this game: same address for everyone, no expiry
  local: true,
  song: x,
});

/**
 * A player's songs from files, by the album in their tags (in the order first added): [{ name,
 * count, image }]. No album tag: the folder they came from ("Choose a folder" only: the browser
 * doesn't say which folder a file picked one by one was in). Neither: name null.
 */
export function localFolders(songs) {
  const out = new Map();
  for (const t of songs) {
    const name = t.song?.album || t.song?.folder || null;
    const f = out.get(name) || out.set(name, { name, count: 0, image: null }).get(name);
    f.count++;
    f.image ||= t.image || null;
  }
  return [...out.values()];
}

/** Songs read from a list of `total`: each one stands for as many songs as were left unread (see pickBalanced). */
const withOdds = (tracks, total) => (total > tracks.length ? tracks.map((t) => ({ ...t, odds: total / tracks.length })) : tracks);

/** A song as players see it. With `tr` (a round's translations, for players who want them): "Yoru ni Kakeru (夜に駆ける)", artists in English. */
export const publicTrack = (t, tr = null) => ({
  title: tr?.titles.get(t.title) || t.title,
  artists: t.artists.map((n) => tr?.names.get(n) || n),
  album: t.album,
  image: t.image,
  spotifyId: (!t.unplayable && t.spotifyId) || null,
  deezerId: t.deezerId || null,
  local: !!t.local,
});

export class Room {
  /**
   * @param {string} code
   * @param {{ emit: (socketId: string, event: string, data: any) => void,
   *           spotifyFor: (playerId: string) => import('./spotify.js').SpotifyClient | null }} deps
   */
  constructor(code, deps) {
    this.code = code;
    this.deps = { deezer: DEEZER, publicLookup: lookupSpotifyIdsPublicly, toEnglish, romanizeTitle, findOnDeezer: resolvePreview, indexPace: INDEX_PACE, ...deps };
    this.players = new Map();
    this.hostId = null;
    // preferShared off by default: strict equal share per player (songs in common count for whoever they were drawn for).
    this.settings = { rounds: 10, roundTime: 15, preferShared: false, sharedOnly: false, charts: false, startAt: 'random', noRepeats: true, speed: 0, choices: 4, commonArtists: true, runOut: 'fill', onlyFrom: null };
    this.state = 'lobby';
    this.loading = null;
    this.game = null;
    this.notice = null;
    this.timer = null;
    this.emptySince = null;
    this.runId = 0;
    this.banned = new Set(); // players the host removed: they can't rejoin this room
    // Songs played in this room's games (track key → times played): not repeated while others
    // are left; once they come back, the least played first, drawn at random among equals.
    // It starts with the songs heard in earlier games on this computer (see lib/history.js), so a
    // new launch doesn't bring them back.
    this.played = this.deps.history?.heard() || new Map();
    this.lastPool = new Set(); // the songs the last game was drawn from: the next one starts with others
    this.owed = new Map(); // player → part of a round still due, from games that couldn't be split evenly (see pickBalanced)
    // The evening's scoreboard: every game's points add up while the room lasts, until the host
    // ends the night (then the champion is shown to everyone and a new night starts).
    this.night = { games: 0, totals: new Map(), rounds: [] }; // totals: player id → { name, avatar, points, wins, games }; rounds: for its "Best of"
    this.nightResult = null; // the last night that ended: { id, games, standings }
    this.nightsEnded = 0;
    this.chatLog = []; // the last CHAT_KEEP messages: { id, from, name, text, at }
    this.chatSeq = 0;
    // "who has this song": libraries read in the background, one request at a time
    this.indexQueue = [];
    this.indexing = false;
    this.indexPausedUntil = 0;
    this.destroyed = false;
  }

  // ---------- library index ("who has this song") ----------

  /** Read a list into a player's index, gently, in the background. */
  queueIndex(p, key, pace, pages) {
    p.index ||= new LibraryIndex();
    if (p.index.queued.has(key)) return;
    p.index.queued.add(key);
    this.indexQueue.push({ playerId: p.id, key, pace, pages, tries: 0 });
    this.runIndexer();
  }

  /**
   * Spotify libraries are NOT read in the background: that used up the Spotify app's request
   * allowance (all players share one app) and got it paused for hours. For Spotify players,
   * "who has this song" uses the playlists picked for the game (the songs read for it) and,
   * once per game, one request asking which of the game's songs are in their Liked Songs.
   */
  /** Once per game: which of its songs each Spotify player has in their Liked Songs. */
  async checkLiked(rounds) {
    const ids = rounds.map((r) => r.track.spotifyId).filter(Boolean);
    if (!ids.length || Date.now() < spotifyPause.until) return;
    await Promise.all(
      [...this.players.values()].map(async (p) => {
        const client = p.spotify ? this.deps.spotifyFor(p.id) : null;
        if (!client?.likedAmong) return;
        try {
          const liked = await client.likedAmong(ids);
          (p.index ||= new LibraryIndex()).add(rounds.map((r) => r.track).filter((t) => liked.has(t.spotifyId)), 'Liked Songs');
        } catch (e) {
          console.error(`[room ${this.code}] Liked Songs check for ${p.name}: ${e.message}`);
        }
      }),
    );
  }

  indexDeezerList(p, list) {
    const pages = this.deps.deezer.pages;
    if (!pages) return;
    const name = list.loved ? 'Deezer Loved tracks' : `“${list.name}” (Deezer)`;
    this.queueIndex(p, `deezer:${list.kind}:${list.id}`, this.deps.indexPace.deezer, async function* () {
      for await (const tracks of pages(list.kind, list.id, { image: list.image })) yield { source: name, tracks };
    });
  }

  async runIndexer() {
    if (this.indexing) return;
    this.indexing = true;
    try {
      while (this.indexQueue.length && !this.destroyed) {
        const job = this.indexQueue.shift();
        const p = this.players.get(job.playerId);
        if (!p?.index) continue;
        try {
          for await (const { source, tracks } of job.pages()) {
            if (this.destroyed || this.players.get(job.playerId) !== p) break;
            p.index.add(tracks, source);
            // Gentle on the Spotify app shared by everyone, and out of the way while a game loads.
            await sleep(job.pace);
            while (!this.destroyed && (this.state === 'loading' || Date.now() < this.indexPausedUntil)) await sleep(500);
          }
        } catch (e) {
          if (e?.status === 429) {
            // Spotify asks to slow down: stay away as long as it says (at least a minute), so
            // the lobby and the games keep their share of the app's requests.
            const waitS = Math.max(60, Number(e.retryAfter) || 0);
            this.indexPausedUntil = Date.now() + waitS * 1000;
            console.error(`[room ${this.code}] library reading paused ${waitS} s: Spotify says too many requests`);
            if (job.tries < 2) this.indexQueue.push({ ...job, tries: job.tries + 1 });
          }
        }
      }
    } finally {
      this.indexing = false;
    }
  }

  /** Everyone who has this song somewhere in their library, with the lists it's in. */
  holdersOf(track) {
    return [...this.players.values()]
      .map((q) => ({ id: q.id, name: q.name, where: q.index?.find(track) || [] }))
      .filter((h) => h.where.length)
      .map((h) => ({ ...h, where: h.where.slice(0, 3), more: Math.max(0, h.where.length - 3) }));
  }

  // ---------- players ----------

  join({ id, name, avatar, spotify, translate }, socketId) {
    let p = this.players.get(id);
    if (!p) {
      p = { id, sources: noSources(), audio: 'clips', score: 0, streak: 0, lastPoints: 0, ready: false, translate: true, sockets: new Set() };
      this.players.set(id, p);
    }
    if (typeof translate === 'boolean') p.translate = translate;
    Object.assign(p, { name, avatar, spotify, connected: true });
    this.dropSpotifyPicks(p);
    p.sockets.add(socketId);
    clearTimeout(p.dropTimer);
    this.emptySince = null;
    if (!this.hostId || !this.players.get(this.hostId)?.connected) this.hostId = id;
    this.broadcast();
    if (spotify) this.retryPasted();
    return p;
  }

  /** Without a Spotify login, a player has no Spotify picks and hears the clips. */
  dropSpotifyPicks(p) {
    if (!p.spotify) Object.assign(p, { sources: noSources(), audio: 'clips' });
  }

  /** Japanese titles in romaji and artists in English, or the originals: each player's own choice. */
  setTranslate(playerId, on) {
    const p = this.players.get(playerId);
    if (!p || p.translate === !!on) return;
    p.translate = !!on;
    this.broadcast();
  }

  /** "I'm ready" in the lobby (the host starts the game once everyone is). */
  setReady(playerId, ready) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return;
    p.ready = !!ready;
    this.broadcast();
  }

  /** Players the host is waiting for: everyone here but the host who hasn't clicked "Ready". */
  notReady() {
    return [...this.players.values()].filter((p) => p.connected && p.id !== this.hostId && !p.ready);
  }

  /** The host's "Start game" button: only once everyone is ready. */
  startWhenReady(playerId) {
    if (playerId !== this.hostId || this.state !== 'lobby') return { ok: false };
    const waiting = this.notReady();
    if (waiting.length) return { ok: false, error: `Waiting for ${waiting.map((p) => p.name).join(', ')} to be ready.` };
    this.start(playerId);
    return { ok: true };
  }

  socketGone(playerId, socketId) {
    const p = this.players.get(playerId);
    if (!p) return;
    p.sockets.delete(socketId);
    if (p.sockets.size) return;
    p.connected = false;
    // In the lobby, forget players who don't come back (a page reload reconnects within a second).
    p.dropTimer = setTimeout(() => {
      if (!p.connected && this.state === 'lobby') this.remove(playerId);
    }, 30_000);
    this.afterPresenceChange();
  }

  /**
   * The host removes a player: out of the room now, can't come back to this room, and all
   * their songs go too (their library, pasted songs and Deezer lists leave with them; in a
   * game, the upcoming rounds with their songs are dropped). Returns their socket ids.
   */
  kick(byId, targetId) {
    const p = this.players.get(targetId);
    if (byId !== this.hostId || targetId === byId || !p) return null;
    const sockets = [...p.sockets];
    this.banned.add(targetId);
    const g = this.game;
    if (g) {
      const theirs = (r) => r.track.drawnFor === targetId || r.owners.every((o) => o === targetId);
      // keep rounds already played and the one on screen; drop their upcoming ones
      g.rounds = g.rounds.filter((r, i) => i <= g.index || !theirs(r));
      g.answers?.delete(targetId);
      g.mix = (g.mix || []).filter((m) => m.name !== p.name);
    }
    this.notice = null;
    this.remove(targetId);
    return sockets;
  }

  remove(playerId) {
    const p = this.players.get(playerId);
    if (!p) return;
    clearTimeout(p.dropTimer);
    this.players.delete(playerId);
    if (this.settings.onlyFrom === playerId) this.settings.onlyFrom = null; // their music left with them
    this.afterPresenceChange();
  }

  afterPresenceChange() {
    const connected = [...this.players.values()].filter((p) => p.connected);
    if (!this.players.get(this.hostId)?.connected) this.hostId = connected[0]?.id ?? [...this.players.keys()][0] ?? null;
    if (!connected.length) this.emptySince ??= Date.now();
    // If everyone still here has answered, don't make them wait for someone who left.
    if (this.game?.phase === 'question' && this.allAnswered()) this.reveal();
    else this.broadcast();
  }

  updatePlayer(playerId, patch) {
    const p = this.players.get(playerId);
    if (!p) return;
    Object.assign(p, patch);
    this.dropSpotifyPicks(p);
    this.broadcast();
    if (p.spotify) this.retryPasted();
  }

  // ---------- pasted songs (players without a Spotify login) ----------
  // In the Spotify app on a computer: Liked Songs (or a playlist) → Ctrl+A → Ctrl+C → paste.
  // That gives song links only; titles and artists are looked up with the login of a
  // player who is logged in to Spotify (normally the host, who owns the Spotify app).

  addPasted(playerId, text) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return { ok: false, error: 'You can add songs while in the lobby.' };
    const ids = extractTrackIds(text);
    if (!ids.length) {
      return {
        ok: false,
        error: /spotify\.com\/(intl-[a-z-]+\/)?(playlist|album|collection)/.test(text)
          ? 'That’s a playlist link. Open it in the Spotify app, select the songs (Ctrl+A), copy them (Ctrl+C) and paste here.'
          : 'No Spotify song links in what you pasted. Select the songs in the Spotify app (Ctrl+A), copy (Ctrl+C), then paste.',
      };
    }
    const before = p.pasted?.ids || [];
    const all = [...new Set([...before, ...ids])].slice(0, PASTE_MAX);
    if (all.length > before.length) {
      this.mixAgain([...(p.pasted?.known?.values() || [])].map((t) => t.key), before.length); // the ones looked up so far: every one heard is among them
      (p.added ||= new Set()).add('pasted');
    }
    (p.index ||= new LibraryIndex()).addIds(all, 'pasted songs');
    p.pasted = { ids: all, tracks: null, status: 'pending', image: null };
    this.broadcast();
    this.resolvePasted(p);
    return { ok: true, added: all.length - before.length, total: all.length };
  }

  clearPasted(playerId) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return;
    p.pasted = null;
    this.broadcast();
  }

  /** A Spotify login to look songs up with: the host's if possible. */
  spotifyLookup() {
    const order = [this.players.get(this.hostId), ...this.players.values()];
    for (const q of order) {
      if (!q?.spotify || !q.connected) continue;
      const client = this.deps.spotifyFor(q.id);
      if (client) return client;
    }
    return null;
  }

  /**
   * Titles and artists for pasted song links. First with a logged-in player's Spotify login
   * (exact); if Spotify refuses or is over its request limit, or nobody is logged in, through
   * Spotify's public song pages + Deezer (no login needed, matched by title).
   */
  async resolvePasted(p) {
    const job = p.pasted;
    if (!job || job.status === 'loading' || job.status === 'ready') return;
    job.status = 'loading';
    job.reason = null;
    this.broadcast();
    // A random sample is plenty to start with; each game draws a fresh one (samplePasted).
    const { tracks, reason } = await this.lookupIds(shuffle(job.ids).slice(0, PASTE_SAMPLE));
    if (p.pasted !== job) return;
    job.known ||= new Map();
    for (const t of tracks) job.known.set(t.spotifyId, t);
    Object.assign(job, {
      tracks,
      status: tracks.length ? 'ready' : 'error',
      reason: tracks.length ? null : reason || 'none of these songs could be found',
      image: tracks.find((t) => t.image)?.image || null,
    });
    this.broadcast();
  }

  /** Titles and artists for Spotify song ids: Spotify login first, public song pages as backup. */
  async lookupIds(ids) {
    let tracks = [];
    let reason = null;
    const client = this.spotifyLookup();
    if (client && ids.length) {
      try {
        tracks = await client.tracksByIds(ids);
      } catch (e) {
        reason = explainProblem(e);
      }
    }
    if (tracks.length < Math.min(ids.length, 8)) {
      const have = new Set(tracks.map((t) => t.spotifyId));
      try {
        tracks.push(...(await this.deps.publicLookup(ids.filter((id) => !have.has(id)))));
      } catch (e) {
        reason ||= e.message;
      }
    }
    return { tracks, reason };
  }

  /** Looks up the pasted ids not known yet, into job.known: { tracks, reason } of that lookup. */
  async learnPasted(job, ids) {
    job.known ||= new Map();
    const missing = ids.filter((id) => !job.known.has(id));
    if (!missing.length) return { tracks: [], reason: null };
    const res = await this.lookupIds(missing);
    for (const t of res.tracks) job.known.set(t.spotifyId, t);
    return res;
  }

  /**
   * This game's pasted songs: a fresh random sample of everything pasted, songs not played yet
   * in this room first. Songs already looked up are reused; only new ones are looked up.
   */
  async samplePasted(p) {
    const job = p.pasted;
    if (!job?.ids?.length) return [];
    job.known ||= new Map();
    const kept = this.keptSongs();
    const played = (id) => this.settings.noRepeats && this.played.has(job.known.get(id)?.key);
    const returns = (id) => played(id) && kept.has(job.known.get(id).key); // may come back at any time
    const ids = shuffle(job.ids);
    // Enough for a whole game from this one player (long games need more than the usual 20).
    const size = Math.max(PASTE_SAMPLE, this.settings.rounds + 5);
    const waiting = [...ids.filter((id) => !played(id)), ...ids.filter((id) => played(id) && !returns(id))];
    const sample = withReturning(ids, waiting, returns).slice(0, size);
    const { tracks, reason } = await this.learnPasted(job, sample);
    if (!tracks.length && !sample.some((id) => job.known.has(id))) throw new Error(reason || 'they couldn’t be looked up');
    if (p.pasted === job && job.status !== 'ready' && job.known.size) {
      Object.assign(job, { status: 'ready', reason: null, tracks: [...job.known.values()].slice(0, PASTE_SAMPLE), image: [...job.known.values()].find((t) => t.image)?.image || null });
    }
    return withOdds(sample.map((id) => job.known.get(id)).filter(Boolean), ids.length);
  }

  retryPasted() {
    for (const q of this.players.values()) if (q.pasted?.status === 'waiting') this.resolvePasted(q);
  }

  // ---------- songs from the player's own files ----------
  // The browser cuts a 30 s clip out of each file and uploads it (see lib/localsongs.js); the
  // songs arrive here already checked. Taken at any time: a game reads them when it starts.

  /** Add songs (already uploaded and checked). Same song twice (title + artist): kept once. */
  /** `isNew` false: songs back from another day, those already heard still wait their turn. */
  addLocal(playerId, songs, { isNew = true } = {}) {
    const p = this.players.get(playerId);
    if (!p) return { ok: false, error: 'Join a room first.' };
    p.local ||= [];
    const have = new Set(p.local.map((t) => t.key));
    const fresh = songs.map(localTrack).filter((t) => !have.has(t.key) && have.add(t.key));
    const room = LOCAL_MAX - p.local.length;
    if (room <= 0) return { ok: false, error: `You already have ${LOCAL_MAX} songs from files: remove some first.` };
    const added = fresh.slice(0, room);
    if (added.length && isNew) {
      this.mixAgain(p.local.map((t) => t.key));
      (p.added ||= new Set()).add('files');
    }
    p.local.push(...added);
    (p.index ||= new LibraryIndex()).add(added, 'files');
    this.broadcast();
    return { ok: true, added: added.length, total: p.local.length };
  }

  /**
   * New songs came into a list: its older ones (`keys`) start a new round with them. Songs already
   * heard wait until all the others were, on other days too, so without this only the new songs
   * would come up until they run out. The very last songs heard still wait. A list (of `size`
   * songs, when `keys` is only a part of it) that was heard by half or less goes on as it was:
   * enough of its songs are left to come up next to the new ones.
   */
  mixAgain(keys, size = keys.length) {
    const justHeard = new Set([...this.played.keys()].slice(-JUST_HEARD));
    const heard = keys.filter((key) => this.played.has(key));
    const again = heard.length > size / 2 ? heard.filter((key) => !justHeard.has(key)) : [];
    for (const key of again) this.played.delete(key);
    this.deps.history?.forget(again);
    for (const key of keys) this.lastPool.delete(key); // being in the last game's pool doesn't put them behind the new ones either
  }

  /**
   * When a game starts: did this player bring something new since the last one? Then their older
   * lists are mixed again (see mixAgain). `lists` is what was just read: list → its songs' keys.
   * Which lists they already played with is remembered between launches: Spotify playlists are
   * ticked again each time, that doesn't make them new. Unknown (a first game): nothing is new.
   */
  noteLists(p, lists) {
    const added = p.added || new Set(); // files, single songs or pasted songs added since: their own older songs are already mixed
    const isOld = (id) => !added.has(id) && (!p.usedLists || p.usedLists.has(id));
    if (added.size || [...lists.keys()].some((id) => !isOld(id))) {
      for (const [id, keys] of lists) if (isOld(id)) this.mixAgain(keys);
    }
    p.added = null;
    if (!lists.size) return;
    p.usedLists = new Set([...(p.usedLists || []), ...lists.keys()].slice(-USED_LISTS_MAX));
    this.deps.keepLists?.(p.id, [...p.usedLists]);
  }

  /** The lists a remembered player already played with, on other days (see noteLists). */
  restoreLists(playerId, saved) {
    const p = this.players.get(playerId);
    if (!p || p.usedLists || !Array.isArray(saved)) return;
    p.usedLists = new Set(saved.filter((id) => typeof id === 'string').slice(-USED_LISTS_MAX));
  }

  removeLocal(playerId, key) {
    const p = this.players.get(playerId);
    if (!p?.local) return;
    p.local = p.local.filter((t) => t.key !== key);
    p.index?.remove({ key }, 'files');
    if (!p.local.length) p.local = null;
    this.broadcast();
  }

  clearLocal(playerId) {
    const p = this.players.get(playerId);
    if (!p?.local) return;
    for (const t of p.local) p.index?.remove(t, 'files');
    p.local = null;
    this.broadcast();
  }

  /** What to remember of a player's songs from files (as stored), or null. */
  localOf(playerId) {
    const list = this.players.get(playerId)?.local;
    return list?.length ? list.map((t) => t.song) : null;
  }

  /** A remembered player's songs from files, back as they left them (only if they have none here yet). */
  restoreLocal(playerId, songs) {
    const p = this.players.get(playerId);
    if (!p || p.local?.length || !songs?.length) return;
    this.addLocal(playerId, songs, { isNew: false }); // back from another day, not new
  }

  // ---------- songs a player marks in their lists ----------
  // Two sets of song keys per player, kept the same way: 'excluded' and 'kept'.

  /** Many at once: one update for everyone, not one per song. */
  setMarks(playerId, mark, keys, on) {
    const p = this.players.get(playerId);
    if (!p || !Array.isArray(keys)) return;
    const set = (p[mark] ||= new Set());
    for (const key of keys.slice(0, MARKS_MAX)) {
      if (!validKey(key)) continue;
      if (!on) set.delete(key);
      else if (set.size < MARKS_MAX) set.add(key);
    }
    this.broadcast();
  }

  marksOf(playerId, mark) {
    const set = this.players.get(playerId)?.[mark];
    return set?.size ? [...set] : null;
  }

  restoreMarks(playerId, mark, keys) {
    const p = this.players.get(playerId);
    if (!p || p[mark]?.size || !Array.isArray(keys)) return;
    p[mark] = new Set(keys.filter(validKey).slice(0, MARKS_MAX));
  }

  /** Did this player mark this song? (for the lists opened in the lobby) */
  hasMark(playerId, mark, key) {
    return !!this.players.get(playerId)?.[mark]?.has(key);
  }

  // ---------- songs a player leaves out ----------
  // Opened in the lobby, a list shows its songs; the ones the player unticks never come up from
  // their music (by title + artist, so it holds in every list and on every service). Someone
  // else who has the same song can still bring it.

  setExcluded(playerId, key, out) {
    if (validKey(key)) this.setExcludedMany(playerId, [key], out);
  }

  /** Many at once ("Untick all" / "Tick all" in a list): one update for everyone, not one per song. */
  setExcludedMany(playerId, keys, out) { this.setMarks(playerId, 'excluded', keys, out); }

  clearExcluded(playerId) {
    const p = this.players.get(playerId);
    if (!p?.excluded?.size) return;
    p.excluded.clear();
    this.broadcast();
  }

  excludedOf(playerId) { return this.marksOf(playerId, 'excluded'); }

  restoreExcluded(playerId, keys) { this.restoreMarks(playerId, 'excluded', keys); }

  /** Is this song left out by this player? (for the lists opened in the lobby) */
  isExcluded(playerId, key) { return this.hasMark(playerId, 'excluded', key); }

  // ---------- songs a player lets come back ----------
  // Marked in a list's songs: they stay in the draw even right after they were heard.

  setKept(playerId, key, on) {
    if (validKey(key)) this.setMarks(playerId, 'kept', [key], on);
  }

  keptOf(playerId) { return this.marksOf(playerId, 'kept'); }

  restoreKept(playerId, keys) { this.restoreMarks(playerId, 'kept', keys); }

  /** Does this player let this song come back? (for the lists opened in the lobby) */
  isKept(playerId, key) { return this.hasMark(playerId, 'kept', key); }

  /** The songs anyone here lets come back. */
  keptSongs() {
    return new Set([...this.players.values()].filter((p) => p.connected).flatMap((p) => [...(p.kept || [])]));
  }

  /** One page of the player's pasted songs, looked up as needed: { songs, next, total }. */
  async pastedPage(playerId, offset = 0) {
    const job = this.players.get(playerId)?.pasted;
    if (!job?.ids?.length) return { songs: [], next: null, total: 0 };
    const o = Math.max(0, Math.floor(Number(offset)) || 0);
    const ids = job.ids.slice(o, o + 50);
    await this.learnPasted(job, ids);
    return { songs: ids.map((id) => job.known.get(id)).filter(Boolean), next: o + 50 < job.ids.length ? o + 50 : null, total: job.ids.length };
  }

  // ---------- Deezer (public profiles, playlists and albums: no login) ----------

  async addDeezer(playerId, text) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return { ok: false, error: 'You can add music while in the lobby.' };
    const link = await this.deps.deezer.parseLink(text);
    if (!link) return { ok: false, error: 'That isn’t a Deezer profile, playlist, album, artist or song link.' };
    if (link.kind === 'track') return this.addDeezerSong(p, link.id);
    p.deezer ||= { profile: null, available: [], picks: [], songs: [] };
    if (link.kind === 'profile') {
      const res = await this.deps.deezer.profile(link.id);
      if (res.error) return { ok: false, error: res.error };
      if (!res.playlists.length) {
        return { ok: false, error: `${res.profile.name}’s Loved tracks and playlists are private on Deezer. Make them public, or paste a public playlist link instead.` };
      }
      p.deezer.profile = res.profile;
      p.deezer.available = res.playlists.slice(0, DEEZER_LISTS_MAX);
      // Start with Loved tracks (Deezer's liked songs) picked.
      const loved = res.playlists.find((x) => x.loved);
      if (loved && !p.deezer.picks.some((x) => x.id === loved.id)) p.deezer.picks.push(loved);
      for (const list of p.deezer.available) this.indexDeezerList(p, list); // selected or not
      this.broadcast();
      return { ok: true, added: loved ? 'Loved tracks' : null, profile: res.profile.name };
    }
    const c = await this.deps.deezer.collection(link.kind, link.id);
    if (c.error) return { ok: false, error: c.error };
    p.deezer ||= { profile: null, available: [], picks: [], songs: [] }; // removed meanwhile
    if (!p.deezer.picks.some((x) => x.id === c.id && x.kind === c.kind)) {
      if (p.deezer.picks.length >= DEEZER_PICKS_MAX) return { ok: false, error: `You already have ${DEEZER_PICKS_MAX} Deezer lists, the most a player can add. Remove one first.` };
      p.deezer.picks.push(c);
    }
    this.indexDeezerList(p, c);
    this.broadcast();
    return { ok: true, added: c.name };
  }

  /** One Deezer song (the search box, or its link). It's kept whole: nothing to read again when a game starts. */
  async addDeezerSong(p, id) {
    const t = await this.deps.deezer.track(id);
    if (t.error) return { ok: false, error: t.error };
    p.deezer ||= { profile: null, available: [], picks: [], songs: [] };
    const songs = (p.deezer.songs ||= []);
    if (!songs.some((x) => x.id === String(id))) {
      if (songs.length >= DEEZER_SONGS_MAX) return { ok: false, error: `You already have ${DEEZER_SONGS_MAX} single songs, the most a player can add. Remove one first.` };
      this.mixAgain(songs.map((x) => x.key));
      (p.added ||= new Set()).add('songs');
      // Without its clip: that address only works for a few minutes.
      songs.push({ id: String(id), ...t, preview: null });
      p.excluded?.delete(t.key); // added on purpose: no longer left out
      (p.index ||= new LibraryIndex()).add([t], 'Deezer songs');
    }
    this.broadcast();
    return { ok: true, added: t.title };
  }

  // ---------- Spotify playlists added by link (no Spotify login needed for the one who adds them) ----------

  /**
   * The Spotify logins a player's linked playlists can be read with: their own first, then the
   * others' in the room (Spotify lets only a few people log in; one is enough for everyone's links).
   */
  spotifyReaders(p) {
    const out = [];
    for (const q of new Set([p, this.players.get(this.hostId), ...this.players.values()])) {
      const client = q?.spotify && q.connected ? this.deps.spotifyFor(q.id) : null;
      if (client) out.push({ client, own: q === p });
    }
    return out;
  }

  /** read(client, own) with the first of those logins that Spotify accepts for it. */
  async throughSpotify(p, read) {
    let refused = null;
    for (const { client, own } of this.spotifyReaders(p)) {
      try {
        return await read(client, own);
      } catch (e) {
        if (![401, 403, 404].includes(e.status)) throw e;
        refused = e;
      }
    }
    throw refused || new Error('nobody here is logged in to Spotify');
  }

  /** One link or several pasted together: { ok, added: [names], failed: [why] }. */
  async addSpotifyLists(playerId, text) {
    const added = [];
    const failed = [];
    const ids = spotifyPlaylistIds(text);
    // One after the other: each takes a few requests of the one login they're all read with.
    for (const link of ids.length ? ids.map((id) => `spotify:playlist:${id}`) : [text]) {
      const res = await this.addSpotifyList(playerId, link);
      if (res.ok) added.push(res.added);
      else failed.push(res.error);
    }
    return { ok: added.length > 0, added, failed };
  }

  async addSpotifyList(playerId, text) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return { ok: false, error: 'You can add music while in the lobby.' };
    const id = spotifyPlaylistId(text);
    if (!id) return { ok: false, error: 'That isn’t a Spotify playlist link.' };
    const have = (p.spotLists || []).find((x) => x.id === id) || (p.spotify && p.sources.playlists.find((x) => x.id === id));
    if (have) return { ok: true, added: have.name };
    if ((p.spotLists?.length || 0) >= SPOT_LISTS_MAX) return { ok: false, error: `You already have ${SPOT_LISTS_MAX} Spotify playlists by link, the most a player can add. Remove one first.` };
    if (!this.spotifyReaders(p).length) {
      return { ok: false, error: 'Someone in the room has to be logged in to Spotify for the game to read this playlist. Try again once they are, or copy its songs into the Paste tab.' };
    }
    let list;
    try {
      list = await this.throughSpotify(p, async (client, own) => {
        const info = await client.playlistInfo(id);
        // Never show someone a private playlist that only another player's login can see.
        if (info.private && !own) throw Object.assign(new Error('private'), { status: 403, isPrivate: true });
        return info;
      });
    } catch (e) {
      if (e.isPrivate) return { ok: false, error: 'That playlist is private. Make it public in Spotify (••• → Add to profile), then paste the link again.' };
      if (e.status === 403 || e.status === 404) return { ok: false, error: 'Spotify doesn’t let the game read that playlist: it’s private, or made by Spotify itself. Copy its songs into the Paste tab instead.' };
      return { ok: false, error: `Couldn’t read that playlist: ${explainProblem(e)}.` };
    }
    if (!list.total) return { ok: false, error: `“${list.name}” has no songs.` };
    if (!(p.spotLists ||= []).some((x) => x.id === id)) p.spotLists.push({ id, name: list.name.slice(0, 100), total: list.total, image: list.image });
    this.broadcast();
    return { ok: true, added: list.name };
  }

  removeSpotifyList(playerId, id) {
    const p = this.players.get(playerId);
    if (!p?.spotLists || this.state !== 'lobby') return;
    p.spotLists = p.spotLists.filter((x) => x.id !== id);
    this.broadcast();
  }

  /** What to remember of a player's linked Spotify playlists, or null. */
  spotListsOf(playerId) {
    const lists = this.players.get(playerId)?.spotLists;
    return lists?.length ? lists : null;
  }

  /** A remembered player's linked playlists, back as they left them (no Spotify request: a game reads them). */
  restoreSpotLists(playerId, saved) {
    const p = this.players.get(playerId);
    if (!p || p.spotLists || !Array.isArray(saved)) return;
    p.spotLists = saved.filter((x) => spotifyPlaylistId(`spotify:playlist:${x?.id}`) === x?.id).slice(0, SPOT_LISTS_MAX);
    this.broadcast();
  }

  /** A page of one of the player's linked playlists, to look through it in the lobby (null: not one of theirs). */
  spotListPage(playerId, id, offset) {
    const p = this.players.get(playerId);
    if (!p?.spotLists?.some((x) => x.id === id)) return null;
    return this.throughSpotify(p, (client) => client.listPage(id, offset));
  }

  /**
   * "↻ Refresh": the player's Deezer lists read again, for playlists made (or changed) since
   * they pasted the link. New lists show up unpicked; picked lists get their new size (and are
   * read again for "who has this song"); lists deleted on Deezer leave the picks.
   */
  async refreshDeezer(playerId) {
    const p = this.players.get(playerId);
    const d = p?.deezer;
    if (!d || this.state !== 'lobby') return { ok: false, error: 'You can refresh your music in the lobby.' };
    const oldTotal = new Map([...d.available, ...d.picks].map((x) => [dzKeyOf(x), x.total]));
    const wasInProfile = new Set(d.available.map(dzKeyOf));
    let added = 0;
    if (d.profile?.id) {
      const res = await this.deps.deezer.profile(d.profile.id).catch(() => null);
      if (!res || res.error) return { ok: false, error: res?.error || 'Deezer didn’t answer. Try again in a moment.' };
      if (p.deezer !== d) return { ok: false }; // removed meanwhile
      added = res.playlists.filter((x) => !wasInProfile.has(dzKeyOf(x))).length;
      d.profile = res.profile;
      d.available = res.playlists.slice(0, DEEZER_LISTS_MAX);
    }
    const fresh = new Map(d.available.map((x) => [dzKeyOf(x), x]));
    // Lists pasted by link (not on the profile): asked one by one.
    const linked = d.picks.filter((x) => !fresh.has(dzKeyOf(x)) && !wasInProfile.has(dzKeyOf(x)));
    const again = new Map(await Promise.all(linked.map(async (x) => [dzKeyOf(x), await this.deps.deezer.collection(x.kind || 'playlist', x.id).catch(() => null)])));
    const before = d.picks.length;
    d.picks = d.picks.flatMap((x) => {
      if (fresh.has(dzKeyOf(x))) return [fresh.get(dzKeyOf(x))];
      if (wasInProfile.has(dzKeyOf(x))) return []; // deleted (or made private) on Deezer
      const c = again.get(dzKeyOf(x));
      if (c?.error) return [];
      return [c || x]; // Deezer didn't answer: kept as it was
    });
    const removed = before - d.picks.length;
    const lists = new Map([...d.available, ...d.picks].map((x) => [dzKeyOf(x), x])); // each list once
    for (const [key, list] of lists) {
      if (oldTotal.get(key) === list.total && p.index?.queued.has(key)) continue;
      p.index?.queued.delete(key); // new or changed: read it again
      this.indexDeezerList(p, list);
    }
    this.broadcast();
    return { ok: true, added, removed };
  }

  /** Ticks or unticks a Deezer list; a single song (kind 'track') or a list added by search or link goes away. */
  toggleDeezer(playerId, id, kind = null) {
    const p = this.players.get(playerId);
    if (!p?.deezer || this.state !== 'lobby') return;
    if (kind === 'track') {
      p.deezer.songs = (p.deezer.songs || []).filter((x) => x.id !== id);
      return this.broadcast();
    }
    const same = (x) => x.id === id && (!kind || (x.kind || 'playlist') === kind);
    const i = p.deezer.picks.findIndex(same);
    if (i >= 0) p.deezer.picks.splice(i, 1);
    else {
      const pl = p.deezer.available.find(same);
      if (pl && p.deezer.picks.length < DEEZER_PICKS_MAX) p.deezer.picks.push(pl);
    }
    this.broadcast();
  }

  /** What to remember of a player's Deezer music (profile, picked lists and single songs), or null. */
  deezerOf(playerId) {
    const d = this.players.get(playerId)?.deezer;
    return d && (d.profile || d.picks.length || d.songs?.length) ? { profile: d.profile, picks: d.picks.slice(0, DEEZER_PICKS_MAX), songs: d.songs || [] } : null;
  }

  /**
   * A remembered player's Deezer music, back as they left it: their picks at once, and their
   * profile's lists (to pick more) as soon as Deezer answers. Also when they join during a game:
   * it counts from the next game on (a game reads everyone's music when it starts).
   */
  async restoreDeezer(playerId, saved) {
    const p = this.players.get(playerId);
    if (!p || p.deezer || !saved) return;
    const picks = (Array.isArray(saved.picks) ? saved.picks : []).filter((x) => x && typeof x.id === 'string').slice(0, DEEZER_PICKS_MAX);
    const songs = (Array.isArray(saved.songs) ? saved.songs : []).filter((t) => t && typeof t.id === 'string' && validKey(t.key) && t.title && t.artists?.length).slice(0, DEEZER_SONGS_MAX);
    p.deezer = { profile: saved.profile || null, available: [], picks, songs };
    if (songs.length) (p.index ||= new LibraryIndex()).add(songs, 'Deezer songs');
    for (const list of picks) this.indexDeezerList(p, list);
    this.broadcast();
    if (!saved.profile?.id) return;
    const res = await this.deps.deezer.profile(saved.profile.id).catch(() => null);
    if (!res || res.error || p.deezer?.profile?.id !== saved.profile.id) return;
    p.deezer.profile = res.profile;
    p.deezer.available = res.playlists.slice(0, DEEZER_LISTS_MAX);
    for (const list of p.deezer.available) this.indexDeezerList(p, list);
    this.broadcast();
  }

  clearDeezer(playerId) {
    const p = this.players.get(playerId);
    if (!p || this.state !== 'lobby') return;
    p.deezer = null;
    this.broadcast();
  }

  /**
   * What this player's browser can play: 'spotify' (full songs, Premium), 'deezer' (full songs in
   * their own deezer.com tab, through the Earworm extension) or 'clips' (30 s previews).
   */
  setAudio(playerId, mode) {
    const p = this.players.get(playerId);
    if (!p) return;
    const next = mode === 'spotify' && p.spotify ? 'spotify' : mode === 'deezer' ? 'deezer' : 'clips';
    if (p.audio === next) return;
    p.audio = next;
    this.broadcast();
  }

  /** The Spotify lists a player picked. Taken at any time (someone who joined during a game too): a game reads them when it starts. */
  setSources(playerId, sources) {
    const p = this.players.get(playerId);
    if (!p || !p.spotify) return;
    const playlists = Array.isArray(sources?.playlists) ? sources.playlists : [];
    p.sources = {
      liked: !!sources?.liked,
      likedTotal: Math.max(0, Number(sources?.likedTotal) || 0),
      playlists: playlists
        .filter((x) => x && typeof x.id === 'string' && /^[\w-]{1,64}$/.test(x.id))
        .slice(0, 50)
        .map((x) => ({
          id: x.id,
          name: String(x.name || 'Playlist').slice(0, 100),
          total: Math.max(0, Number(x.total) || 0),
          image: typeof x.image === 'string' && /^https:\/\/[^\s"'<>]{1,500}$/.test(x.image) ? x.image : null,
        })),
    };
    this.broadcast();
  }

  setSettings(playerId, s) {
    if (playerId !== this.hostId || this.state !== 'lobby' || !s) return;
    if (Number.isInteger(s.rounds) && s.rounds >= 1 && s.rounds <= MAX_ROUNDS) this.settings.rounds = s.rounds;
    if (TIME_OPTIONS.includes(s.roundTime)) this.settings.roundTime = s.roundTime;
    if (CHOICE_OPTIONS.includes(s.choices)) this.settings.choices = s.choices;
    if (typeof s.preferShared === 'boolean') this.settings.preferShared = s.preferShared;
    if (typeof s.sharedOnly === 'boolean') this.settings.sharedOnly = s.sharedOnly;
    if (s.speed === 0 || SPEED_OPTIONS.includes(s.speed)) this.settings.speed = s.speed;
    if (typeof s.charts === 'boolean') this.settings.charts = s.charts;
    if (typeof s.noRepeats === 'boolean') this.settings.noRepeats = s.noRepeats;
    if (typeof s.commonArtists === 'boolean') this.settings.commonArtists = s.commonArtists;
    if (['random', 'middle', 'intro'].includes(s.startAt)) this.settings.startAt = s.startAt;
    if (s.onlyFrom === null || this.players.has(s.onlyFrom)) this.settings.onlyFrom = s.onlyFrom; // a player's id: their music alone (null: everyone's)
    if (['fill', 'stop', 'loop'].includes(s.runOut)) this.settings.runOut = s.runOut; // someone hasn't enough songs (see pickBalanced)
    this.broadcast();
  }

  // ---------- game ----------

  async start(playerId) {
    if (playerId !== this.hostId || this.state !== 'lobby') return;
    const run = ++this.runId;
    const stale = () => run !== this.runId || this.state !== 'loading';
    this.state = 'loading';
    this.notice = null;
    this.loading = null;
    this.setLoading('Gathering everyone’s music…', 0);
    const warnings = [];

    try {
      // Read everyone's music at the same time: a random sample of each list, each with a
      // time limit, so one slow or failing library can't stall the game or starve the others.
      this.setLoading('Reading everyone’s music…', 0.05);
      // Only players who are here: someone still reconnecting doesn't bring songs to this game.
      // "Whose music": one player's only. The others' is then read just to know which songs they have in common.
      const only = this.players.get(this.settings.onlyFrom) || null;
      if (only && !only.connected) throw new Error(`${only.name} is reconnecting. Wait for them, or choose whose music to play again.`);
      const readers = only && !this.settings.sharedOnly ? [only] : [...this.players.values()].filter((p) => p.connected);
      const reads = await Promise.all(readers.map((p) => this.readMusic(p)));
      if (stale()) return;
      for (const { p, lists } of reads) this.noteLists(p, lists);

      const contribs = [];
      const report = [];
      for (const { p, tracks, problems, hadMusic } of reads) {
        if (only && p !== only) continue;
        if (only && !tracks.length) {
          throw new Error(hadMusic ? `${p.name}’s music couldn’t be read (${problems.join('; ')}). Try again, or play everyone’s music.` : `${p.name} hasn’t added any music yet. Add some, or play everyone’s music.`);
        }
        if (tracks.length) contribs.push({ playerId: p.id, tracks });
        this.addCovers(tracks);
        if (hadMusic && !tracks.length) {
          warnings.push(`⚠ ${p.name}’s music couldn’t be read (${problems.join('; ')}), so their rounds went to the others.`);
        } else if (problems.length) {
          warnings.push(`Part of ${p.name}’s music couldn’t be read: ${problems.join('; ')}.`);
        }
        report.push({ name: p.name, read: tracks.length, problems });
      }

      if ((this.settings.charts && !only) || !contribs.length) {
        this.setLoading('Adding the top charts…');
        const chart = await chartTracks();
        if (chart.length) contribs.push({ playerId: CHARTS_ID, tracks: chart });
        this.addCovers(chart);
      }
      if (!contribs.length) throw new Error('No music to play: pick some playlists or turn on Top Charts.');

      // "Only songs in common": songs at least two players have, in the lists read for this game
      // or anywhere else in their libraries the game knows of ("who has it").
      const holdersOf = (() => {
        const read = new Map();
        for (const { p, tracks } of reads) {
          for (const t of tracks) (read.get(t.key) || read.set(t.key, new Set()).get(t.key)).add(p.id);
        }
        return (t) => {
          const who = new Set(read.get(t.key));
          for (const q of this.players.values()) if (q.connected && q.index?.find(t).length) who.add(q.id);
          return who;
        };
      })();
      if (this.settings.sharedOnly) {
        for (const c of contribs) c.tracks = c.tracks.filter((t) => holdersOf(t).size >= 2);
        for (let i = contribs.length - 1; i >= 0; i--) if (!contribs[i].tracks.length) contribs.splice(i, 1);
        if (!contribs.length) {
          throw new Error('No songs in common were found: nobody has the same song as someone else. Add more music, or turn off “Only songs in common”.');
        }
      }

      const want = this.settings.rounds;

      // Who plays full songs, and how? Spotify players need a Spotify id, Deezer players (the
      // extension) a Deezer id. If someone needs 30 s clips (phone, no Premium, guest), only songs
      // that have a clip are used, so nobody plays a round in silence.
      const here = [...this.players.values()].filter((p) => p.connected);
      // While Spotify has paused the app, full songs can't be started through it.
      const paused = Date.now() < spotifyPause.until;
      const searcher = paused ? null : here.filter((p) => p.audio === 'spotify').map((p) => this.deps.spotifyFor(p.id)).find(Boolean) || null;
      const onSpotify = here.some((p) => p.audio === 'spotify');
      const onDeezer = here.some((p) => p.audio === 'deezer');
      // A speed round plays everyone the same 30-second clip: only a clip can be cut to the second.
      const fullSongs = !this.settings.speed && here.length > 0 && here.every((p) => p.audio === 'deezer' || (p.audio === 'spotify' && searcher));
      // A song from someone's file plays its own clip, for everyone (also those on full songs:
      // its spotifyUri / deezerId stay empty, so their browsers play the clip).
      const ownClip = (t) => (t.local ? Promise.resolve({}) : null);
      const playable = !fullSongs
        ? (t) => ownClip(t) || resolvePreview(t)
        : async (t) => {
            if (t.local) return {};
            const found = {};
            if (onDeezer && !t.deezerId) {
              const d = await resolvePreview(t);
              if (!d) return null;
              Object.assign(found, d);
            }
            // Deezer songs and charts have no Spotify id; greyed-out Spotify songs (not playable in
            // this country, removed…) have one that won't play: look for a version that does.
            if (onSpotify && (!t.spotifyId || t.unplayable)) {
              const sp = await searcher.searchTrack(t);
              if (!sp) return null;
              Object.assign(found, sp, { unplayable: false });
            }
            return found;
          };
      const label = fullSongs ? 'Lining up songs' : 'Finding playable clips';

      // Equal share of the rounds for every contributor, drawn at random from each library.
      this.setLoading(`${label}… 0/${want}`, 0);
      const { history } = this.deps;
      for (const { playerId: id } of contribs) if (!this.owed.has(id)) this.owed.set(id, history?.owedTo?.(this.nameOf(id, '')) || 0);
      const { picked, pool, gamePool, short } = await pickBalanced(contribs, {
        want,
        preferShared: this.settings.preferShared && !this.settings.sharedOnly,
        isPlayable: playable,
        onProgress: (n) => !stale() && this.setLoading(`${label}… ${n}/${want}`, n / want),
        avoid: this.settings.noRepeats ? this.played : new Map(), // songs from earlier games come last
        keep: this.keptSongs(), // except the ones players let come back
        lastPool: this.lastPool,
        owed: this.owed,
        runOut: this.settings.runOut,
      });
      if (stale()) return;
      this.lastPool = gamePool;
      history?.setOwed?.(contribs.map(({ playerId: id }) => [this.nameOf(id, ''), this.owed.get(id)]));
      for (const t of picked) markHeard(this.played, t.key);
      if (!picked.length) throw new Error('Couldn’t find a playable song in this mix. Try other playlists.');
      const ranOut = short.map((s) => `${this.nameOf(s.id, '?')} ${s.found ? `has ${s.found} song${s.found === 1 ? '' : 's'} to play` : 'has no song that can be played'}`).join(', ');
      if (short.length && picked.length < want && this.settings.runOut === 'stop') {
        warnings.push(`${ranOut}, so this game stops at ${picked.length} songs.`);
      } else if (short.some((s) => s.found) && this.settings.runOut === 'loop') {
        warnings.push(`${ranOut}: they come back in a new order each time.`);
      } else if (picked.length < want) {
        warnings.push(this.settings.sharedOnly
          ? `Only found ${picked.length} playable song${picked.length === 1 ? '' : 's'} in common, so this game is shorter.`
          : `Only found ${picked.length} playable songs, so this game is shorter.`);
      }
      // Songs in common: everyone who has it counts as bringing it (the reveal's "In common between").
      if (this.settings.sharedOnly) {
        for (const t of picked) t.owners = [...new Set([...t.owners, ...[...holdersOf(t)].filter((id) => this.players.get(id)?.connected)])];
      }

      // Two finishing touches, done together and capped at a few seconds:
      //  - the other audio source where we can (a clip as backup for Spotify players, a Spotify
      //    id for chart songs)
      //  - the artist's other songs on Deezer, for tricky wrong answers
      // The artist look-ups keep going after the game starts: a round whose artist wasn't ready
      // in time gets its wrong answers rebuilt at its own countdown (see nextRound).
      this.setLoading('Picking tricky wrong answers…', 0.95);
      const artistSongs = new Map();
      const lookup = this.deps.deezer.artistTracks;
      const artistJobs = lookup ? picked.map(async (t) => artistSongs.set(t.key, await lookup(t).catch(() => []))) : [];
      await Promise.race([
        Promise.all([
          ...picked.map(async (t) => {
            if (t.local) return; // plays its own clip
            if (!t.preview) Object.assign(t, (await resolvePreview(t).catch(() => null)) || {});
            if ((!t.spotifyId || t.unplayable) && searcher) {
              const sp = await searcher.searchTrack(t).catch(() => null);
              if (sp) Object.assign(t, sp, { unplayable: false });
            }
          }),
          ...artistJobs,
          ...picked.filter((t) => isJapanese(t.title)).map(async (t) => { t.romaji = await plainRomaji(cleanTitle(t.title)); }),
        ]),
        sleep(5000),
      ]);
      if (stale()) return;

      // Who got how many rounds: shown at the start of the game and in the server window.
      const nameOf = (id) => this.nameOf(id, '?');
      const counts = new Map();
      for (const t of picked) counts.set(t.drawnFor, (counts.get(t.drawnFor) || 0) + 1);
      const mix = [...counts].map(([id, rounds]) => ({ name: nameOf(id), rounds }));
      for (const r of reads) if (r.hadMusic && !counts.has(r.p.id)) mix.push({ name: r.p.name, rounds: 0 });
      console.error(
        `[room ${this.code}] ${report.map((x) => `${x.name}: ${x.read} songs read${x.problems.length ? ` (${x.problems.join('; ')})` : ''}`).join(' | ')}` +
          ` → rounds: ${mix.map((m) => `${m.name} ${m.rounds}`).join(', ')}`,
      );
      // Wrong answers: from this game's pool too, plus anything by the artists of its songs.
      const inGame = new Set(picked.map((t) => norm(t.artists[0])));
      let decoys = pool.filter((t) => gamePool.has(t.key) || inGame.has(norm(t.artists[0])));
      if (decoys.length < 12) decoys = pool;
      if (pool.length < 12) decoys = [...pool, ...(await chartTracks())];

      // Already in play order (random, songs in common first when that's on).
      const rounds = picked.map((t) => ({
        track: { ...t },
        choices: makeChoices(t, decoys, artistSongs.get(t.key) || [], this.settings.choices),
        owners: t.owners,
        artistReady: artistSongs.has(t.key) || !lookup,
      }));

      // Japanese names and titles in English / romaji; and, at the same time, one request per
      // Spotify player: which of this game's songs are in their Liked Songs ("who has it").
      this.setLoading('Translating artist names…', 0.98);
      await Promise.all([this.translateRounds(rounds, 0, 4000), Promise.race([this.checkLiked(rounds), sleep(4000)])]);
      if (stale()) return;

      for (const p of this.players.values()) Object.assign(p, { score: 0, streak: 0, lastPoints: 0 });
      this.game = {
        artistSongs,
        decoys,
        rounds,
        index: -1,
        phase: 'countdown',
        answers: new Map(),
        deadline: 0,
        startedAt: 0,
        warnings,
        mix,
        // Someone hears 30 s clips: then everyone does, so the whole room hears the same part of
        // the song at the same moment (a clip is its own excerpt, not where full songs start).
        clipsForAll: !fullSongs,
        speed: this.settings.speed || 0,
        choiceCount: this.settings.choices,
        commonArtists: !!this.settings.commonArtists,
      };
      this.state = 'playing';
      this.loading = null;
      await this.nextRound(true);
    } catch (e) {
      if (stale()) return;
      this.state = 'lobby';
      this.loading = null;
      this.notice = e.message;
      this.broadcast();
    }
  }

  /**
   * Japanese artist names in English, for rounds from `fromIndex` on. Known names are instant;
   * new ones are looked up (MusicBrainz, ~1 per second) for up to `waitMs`, then keep coming in
   * for later rounds. A round someone may already be looking at is never changed.
   * The songs keep their original names: translations go in each round's `tr`, shown only to
   * players who want them (publicTrack, view).
   */
  async translateRounds(rounds, fromIndex, waitMs) {
    const later = rounds.slice(fromIndex);
    const names = later.flatMap((r) => [...r.track.artists, ...r.choices.flatMap((c) => c.artist.split(', '))]);
    const jpNames = [...new Set(names)].filter(isJapanese);
    // Titles: "Yoru ni Kakeru (夜に駆ける)". The original title stays in track.title (searches, saves).
    const titles = later.flatMap((r) => [r.track.title, ...r.choices.map((c) => c.title)]);
    const jpTitles = [...new Set(titles)].filter((t) => isJapanese(t) && !/\(.*[぀-鿿].*\)$/.test(t));
    if (!jpNames.length && !jpTitles.length) return;
    const apply = ([namePairs, titlePairs], from) => {
      rounds.forEach((r, i) => {
        if (i < from) return; // never change a round someone may already be looking at
        r.tr ||= { names: new Map(), titles: new Map() };
        for (const [n, en] of namePairs) if (en && en !== n) r.tr.names.set(n, en);
        for (const [t, ro] of titlePairs) if (ro && ro !== t) r.tr.titles.set(t, ro);
      });
    };
    // Titles (a dictionary on this computer) don't wait for the names (looked up online, one per second).
    const ready = { names: new Map(), titles: new Map() };
    const translations = Promise.all([
      ...jpNames.map(async (n) => ready.names.set(n, await this.deps.toEnglish(n))),
      ...jpTitles.map(async (t) => ready.titles.set(t, await this.deps.romanizeTitle(t))),
    ]);
    const done = await Promise.race([translations.then(() => true), sleep(waitMs).then(() => false)]);
    // What's there by now, plus the names known from before.
    apply([jpNames.map((n) => [n, ready.names.get(n) || knownEnglish(n)]), [...ready.titles]], fromIndex);
    if (done) return;
    translations.then(() => {
      const g = this.game;
      if (g?.rounds === rounds) apply([[...ready.names], [...ready.titles]], g.phase === 'countdown' ? g.index : g.index + 1);
    });
  }

  /** At a round's countdown: if its artist's songs arrived after the game started, use them now. */
  async refreshChoices(r) {
    const g = this.game;
    if (r.artistReady || !g?.artistSongs?.has(r.track.key)) return;
    r.choices = makeChoices(r.track, g.decoys, g.artistSongs.get(r.track.key), g.choiceCount);
    r.artistReady = true;
    await this.translateRounds([r], 0, COUNTDOWN_MS - 500);
  }

  /** One player's songs for a game: pasted, Deezer and Spotify, read in parallel. */
  async readMusic(p) {
    const tracks = [];
    const problems = [];
    const lists = new Map(); // each list read → its songs' keys (see noteLists)
    const { liked, playlists } = p.sources;
    const client = p.spotify && (liked || playlists.length) ? this.deps.spotifyFor(p.id) : null;
    const hadMusic = !!(p.local?.length || p.pasted?.ids?.length || p.deezer?.picks?.length || p.deezer?.songs?.length || p.spotLists?.length || (p.spotify && (liked || playlists.length)));
    const jobs = [];
    // indexAs: also remember these songs for "who has this song", under that list's name
    // total: how many songs the list has (long ones are only sampled, see withOdds)
    const job = (id, label, promise, indexAs = null, total = 0) =>
      jobs.push(
        Promise.race([promise, sleep(READ_TIMEOUT_MS).then(() => { throw new Error('took too long'); })])
          .then((t) => {
            tracks.push(...(total ? withOdds(t, total) : t));
            lists.set(id, t.map((x) => x.key));
            if (indexAs) (p.index ||= new LibraryIndex()).add(t, indexAs);
          })
          .catch((e) => problems.push(`${label}: ${explainProblem(e)}`)),
      );

    // Songs from their own files: already here, nothing to read.
    if (p.local?.length) {
      tracks.push(...p.local.map((t) => ({ ...t })));
      lists.set('files', p.local.map((t) => t.key));
    }
    // Single Deezer songs: kept whole too.
    if (p.deezer?.songs?.length) {
      tracks.push(...p.deezer.songs.map(({ id, ...t }) => t));
      lists.set('songs', p.deezer.songs.map((t) => t.key));
    }
    // Pasted songs: a fresh random sample of everything pasted, every game.
    if (p.pasted?.ids?.length) job('pasted', 'pasted songs', this.samplePasted(p));
    for (const pick of p.deezer?.picks || []) {
      job(dzKeyOf(pick), `“${pick.name}” (Deezer)`, this.deps.deezer.tracks(pick.kind, pick.id, { image: pick.image, max: 200 }), null, pick.total);
    }
    for (const pl of p.spotLists || []) job(`spotify:${pl.id}`, `“${pl.name}”`, this.throughSpotify(p, (reader) => reader.playlistTracks(pl.id, pl.total)), pl.name, pl.total);
    if (client) {
      if (liked) job('spotify:liked', 'Liked Songs', client.liked(p.sources.likedTotal), 'Liked Songs', p.sources.likedTotal);
      for (const pl of playlists) job(`spotify:${pl.id}`, `“${pl.name}”`, client.playlistTracks(pl.id, pl.total), pl.name, pl.total);
    }
    await Promise.all(jobs);
    // Songs this player left out (opened a list in the lobby and unticked them).
    const kept = p.excluded?.size ? tracks.filter((t) => !p.excluded.has(t.key)) : tracks;
    return { p, tracks: kept, problems, hadMusic, lists };
  }

  setLoading(message, progress) {
    this.loading = { message, progress: progress ?? this.loading?.progress ?? 0, covers: this.loading?.covers || [] };
    this.broadcast();
  }

  /** A few album covers from each library, for the "blending" animation while loading. */
  addCovers(tracks) {
    if (!this.loading) return;
    const have = new Set(this.loading.covers);
    const fresh = shuffle([...new Set(tracks.map((t) => t.image).filter(Boolean))]).filter((u) => !have.has(u)).slice(0, 6);
    this.loading.covers = [...this.loading.covers, ...fresh].slice(-24);
    this.broadcast();
  }

  async nextRound(first = false) {
    const g = this.game;
    if (!g || this.state !== 'playing') return;
    g.index++;
    if (g.index >= g.rounds.length) return this.finish();
    const r = g.rounds[g.index];
    if (first && r.track.deezerId) {
      const url = await freshPreview(r.track.deezerId).catch(() => null);
      if (url) r.track.preview = url;
    }
    r.positionMs ??= this.startPosition(r.track);
    r.clipOffsetMs ??= this.clipOffset();
    g.phase = 'countdown';
    g.answers = new Map();
    // The moment the song starts, announced now: every browser starts its sound at exactly this
    // time (in server time), whatever its network delay.
    g.questionAt = Date.now() + COUNTDOWN_MS;
    g.deadline = g.questionAt;
    this.broadcast();
    this.schedule(() => this.openQuestion(), COUNTDOWN_MS);
    this.refreshChoices(r); // choices aren't shown during the countdown, so they can still change
  }

  /** Where full-song (Spotify) playback starts: 0, or a random point in the middle of the song. */
  startPosition(track) {
    if (this.settings.startAt === 'intro' || !track.durationMs) return 0;
    const needed = this.settings.roundTime * 1000 + REVEAL_MS + 5000;
    const latest = track.durationMs - needed; // always leave enough song for the guess and the reveal
    if (latest <= 0) return 0;
    if (this.settings.startAt === 'random') return Math.round(random() * latest); // anywhere in the song
    return Math.round(Math.min(track.durationMs * (0.25 + random() * 0.2), latest));
  }

  /** Where the 30-second clip starts: a random point inside it with "Random", keeping room to guess. */
  clipOffset() {
    if (this.settings.startAt !== 'random') return 0;
    const room = CLIP_MS - this.settings.roundTime * 1000 - 3000;
    return room > 0 ? Math.round(random() * room) : 0;
  }

  openQuestion() {
    const g = this.game;
    if (!g) return;
    g.phase = 'question';
    this.deps.history?.add(g.rounds[g.index]?.track.key); // for the next launches: only songs that really played
    g.reactions = shuffle(REACTION_POOL).slice(0, REACTIONS_SHOWN); // new ones every song, kept until its reveal ends
    // The announced start, not the timer's (a timer can fire a few ms late): matches what players hear.
    g.startedAt = g.questionAt ?? Date.now();
    g.deadline = g.startedAt + this.settings.roundTime * 1000;
    this.broadcast();
    this.schedule(() => this.reveal(), this.settings.roundTime * 1000);
  }

  /**
   * lagMs: this player's one-way network delay. Their answer reached the server that much after
   * they clicked, so it's taken off (everyone hears the song at the same moment, so the click is
   * what counts). Capped, so a bad measure can't give anyone a head start.
   */
  answer(playerId, choiceId, lagMs = 0) {
    const g = this.game;
    if (!g || g.phase !== 'question' || g.answers.has(playerId) || !this.players.has(playerId)) return;
    const choice = g.rounds[g.index].choices.find((c) => c.id === choiceId);
    if (!choice) return;
    const credit = Math.min(MAX_LAG_CREDIT_MS, Math.max(0, Number(lagMs) || 0));
    const ms = Math.max(0, Math.round(Date.now() - g.startedAt - credit));
    const limit = this.settings.roundTime * 1000;
    // 1000 for an instant answer, 350 at the buzzer, 0 if wrong: a faster right answer always
    // scores more than a slower one.
    const points = choice.correct ? Math.round(POINTS_MAX - (POINTS_MAX - POINTS_MIN) * Math.min(1, ms / limit)) : 0;
    g.answers.set(playerId, { choiceId, correct: choice.correct, points, ms, seq: g.answers.size });
    if (this.allAnswered()) this.reveal();
    else this.broadcast();
  }

  /** Is this song in the player's Liked Songs (as far as the game knows)? */
  inLiked(playerId, track) {
    return !!this.players.get(playerId)?.index?.find(track).includes('Liked Songs');
  }

  /** The player's own playlists (not Liked Songs) that have this song: no ♥ for those, they have it already. */
  inPlaylists(playerId, track) {
    return (this.players.get(playerId)?.index?.find(track) || []).filter((name) => name !== 'Liked Songs');
  }

  /** A round of this game whose answer everyone has seen: { r }, or { error } to show the player. */
  revealedRound(index) {
    const g = this.game;
    const r = g?.rounds?.[index];
    if (!r) return { error: 'That song isn’t in this game.' };
    const revealed = this.state === 'final' || index < g.index || (index === g.index && g.phase === 'reveal');
    return revealed ? { r } : { error: 'Wait for the answer first!' };
  }

  /** The Deezer id of a song already answered (to save it to Deezer favourites): known, or found by search. */
  async deezerIdOf(index) {
    const { r, error } = this.revealedRound(index);
    if (error) return { ok: false, error };
    r.dzLookup ||= r.track.deezerId ? Promise.resolve(r.track.deezerId) : this.deps.findOnDeezer(r.track).then((x) => x?.deezerId || null, () => null);
    const id = await r.dzLookup;
    if (!id) r.dzLookup = null; // try again next time (Deezer may have been down)
    return id ? { ok: true, deezerId: String(id) } : { ok: false, error: 'This song couldn’t be found on Deezer.' };
  }

  /** Everyone sees who added a song to their liked songs: once per player and song, not at each click on ♥. */
  tellLiked(playerId, r) {
    if (!this.players.has(playerId) || r.likedBy?.has(playerId)) return false;
    (r.likedBy ||= new Set()).add(playerId);
    for (const q of this.players.values()) {
      const { title } = publicTrack(r.track, q.translate !== false ? r.tr : null); // as this player reads it
      for (const sid of q.sockets) this.deps.emit(sid, 'room:liked', { from: playerId, title });
    }
    return true;
  }

  /** Saved with the Deezer extension: that happens in the player's browser, which then tells the room. */
  likedOnDeezer(playerId, index) {
    const { r } = this.revealedRound(index);
    return !!r && this.tellLiked(playerId, r);
  }

  /**
   * ♥ Save: add a song of this game to the player's Spotify Liked Songs. Only songs already
   * revealed (never the one being guessed), and only for players logged in with Spotify.
   * With like = false, take it out again.
   */
  async likeTrack(playerId, index, like = true) {
    const { r, error } = this.revealedRound(index);
    if (error) return { ok: false, error };
    const p = this.players.get(playerId);
    const client = p?.spotify ? this.deps.spotifyFor(playerId) : null;
    if (!client) return { ok: false, error: 'Log in with Spotify to save songs to your Liked Songs.' };
    if (like && !this.inLiked(playerId, r.track) && this.inPlaylists(playerId, r.track).length) {
      return { ok: false, error: 'You already have it in one of your playlists.' };
    }
    // A login made before saving existed doesn't include the permission: only then is a new login the fix.
    if (client.hasScope && !client.hasScope('user-library-modify')) {
      return { ok: false, error: 'Your Spotify login doesn’t include saving songs yet. Log out and back in once to allow it.' };
    }
    try {
      if (!r.track.spotifyId) {
        // Songs from Deezer or the charts: find the same song on Spotify first.
        const hit = await client.searchTrack(r.track).catch(() => null);
        if (!hit?.spotifyId) return { ok: false, error: 'This song couldn’t be found on Spotify.' };
        r.track.spotifyId = hit.spotifyId;
      }
      if (like) {
        await client.saveTrack(r.track.spotifyId);
        (p.index ||= new LibraryIndex()).add([r.track], 'Liked Songs');
      } else {
        await client.unsaveTrack(r.track.spotifyId);
        p.index?.remove(r.track, 'Liked Songs');
      }
      this.broadcast(); // "Also in" follows
      if (like) this.tellLiked(playerId, r);
      return { ok: true, liked: like, title: r.track.title };
    } catch (e) {
      const what = like ? 'save it' : 'remove it';
      console.error(`[room ${this.code}] ${like ? 'saving' : 'removing'} a song failed: ${e.message}`);
      if (e.status === 401) return { ok: false, error: 'Your Spotify login expired. Log in again to save songs.' };
      if (e.status === 403) return { ok: false, error: `Spotify refused to ${what} (${e.message}).` };
      return { ok: false, error: `Couldn’t ${what}: ${explainProblem(e)}.` };
    }
  }

  /**
   * An emoji, once the player has answered (or at the reveal): shown on everyone's screen at once,
   * also to those still guessing, as many as players like.
   */
  react(playerId, emoji) {
    const p = this.players.get(playerId);
    const g = this.game;
    const open = g?.phase === 'reveal' || (g?.phase === 'question' && g.answers.has(playerId));
    if (!p || this.state !== 'playing' || !open || !g.reactions?.some(([e]) => e === emoji)) return false;
    for (const q of this.players.values()) for (const sid of q.sockets) this.deps.emit(sid, 'room:reaction', { from: playerId, emoji });
    return true;
  }

  /** A chat message: to everyone in the room at once, and kept for those who join later. */
  say(playerId, text) {
    const p = this.players.get(playerId);
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
    if (!p || !clean) return false;
    const msg = { id: ++this.chatSeq, from: playerId, name: p.name, text: clean, at: Date.now() };
    this.chatLog.push(msg);
    if (this.chatLog.length > CHAT_KEEP) this.chatLog.shift();
    for (const q of this.players.values()) for (const sid of q.sockets) this.deps.emit(sid, 'room:chat', msg);
    return true;
  }

  allAnswered() {
    const g = this.game;
    const here = [...this.players.values()].filter((p) => p.connected);
    return here.length > 0 && here.every((p) => g.answers.has(p.id));
  }

  reveal() {
    const g = this.game;
    if (!g || g.phase !== 'question') return;
    clearTimeout(this.timer);
    g.phase = 'reveal';
    // Kept for the end of the game's "Best of".
    const round = g.rounds[g.index];
    round.results = [...g.answers].map(([id, a]) => ({ id, choiceId: a.choiceId, correct: a.correct, ms: a.ms, points: a.points }));
    round.missed = [...this.players.values()].filter((p) => p.connected && !g.answers.has(p.id)).map((p) => p.id);
    for (const p of this.players.values()) {
      const a = g.answers.get(p.id);
      p.lastPoints = a?.points || 0;
      p.score += p.lastPoints;
      p.streak = a?.correct ? p.streak + 1 : 0;
    }
    g.deadline = Date.now() + REVEAL_MS;
    this.broadcast();
    // Re-sign the next clip now so clients can preload it during the reveal.
    const next = g.rounds[g.index + 1];
    if (next?.track.deezerId) {
      freshPreview(next.track.deezerId)
        .then((url) => {
          if (url && this.game === g) {
            next.track.preview = url;
            this.broadcast();
          }
        })
        .catch(() => {});
    }
    this.schedule(() => this.nextRound(), REVEAL_MS);
  }

  finish() {
    clearTimeout(this.timer);
    this.state = 'final';
    this.game.phase = 'done';
    // "Best of the game": 3 of the awards, picked at random once, so everyone sees the same ones.
    this.game.bestOf = bestOf(this.game.rounds, (id) => this.nameOf(id)).slice(0, BEST_OF_SHOWN);
    this.addToNight();
    this.broadcast();
  }

  /** This game's points go on the evening's scoreboard (once per game); the top score wins the game. */
  addToNight() {
    const g = this.game;
    if (!g || g.inNight) return;
    g.inNight = true;
    // Players who were here (or scored): not someone who stayed "reconnecting" the whole game.
    const players = [...this.players.values()].filter((p) => p.connected || p.score > 0);
    const top = Math.max(0, ...players.map((p) => p.score));
    for (const p of players) {
      const t = this.night.totals.get(p.id) || { points: 0, wins: 0, games: 0 };
      Object.assign(t, { name: p.name, avatar: p.avatar || null });
      t.points += p.score;
      t.games += 1;
      if (top > 0 && p.score === top) t.wins += 1; // a tie at the top: a win for each
      this.night.totals.set(p.id, t);
    }
    this.night.games += 1;
    // Every answered round, for the night's "Best of" (what bestOf() reads of a round, no more).
    for (const r of g.rounds) {
      if (!r.results) continue;
      this.night.rounds.push({
        results: r.results, missed: r.missed, owners: r.owners,
        choices: r.choices.map((c) => ({ id: c.id, title: c.title, correct: c.correct })),
        track: { title: r.track.title, artists: r.track.artists, image: r.track.image || null },
      });
    }
    if (this.night.rounds.length > NIGHT_ROUNDS_KEPT) this.night.rounds.splice(0, this.night.rounds.length - NIGHT_ROUNDS_KEPT);
  }

  /** Best first: most points, then most games won. */
  nightStandings() {
    return [...this.night.totals]
      .map(([id, t]) => {
        const p = this.players.get(id);
        return { id, name: p?.name || t.name, avatar: p?.avatar || t.avatar, points: t.points, wins: t.wins, games: t.games, here: !!p?.connected };
      })
      .sort((a, b) => b.points - a.points || b.wins - a.wins);
  }

  /** The host ends the night: everyone sees the champion, and the scoreboard starts again from zero. */
  endNight(playerId) {
    if (playerId !== this.hostId || (this.state !== 'lobby' && this.state !== 'final') || !this.night.games) return false;
    // "Best of the night": the game's awards, over every round of the night (some at random, the same for everyone).
    const nameOf = (id) => this.nameOf(id, this.night.totals.get(id)?.name);
    const awards = bestOf(this.night.rounds, nameOf).slice(0, NIGHT_BEST_OF_SHOWN);
    this.nightResult = { id: ++this.nightsEnded, games: this.night.games, standings: this.nightStandings(), bestOf: awards };
    this.night = { games: 0, totals: new Map(), rounds: [] };
    this.broadcast();
    return true;
  }

  /**
   * Back to the lobby: from the end screen, or the host ends a game early ("End game"), while it
   * plays or loads. A game ended early doesn't count on tonight's scoreboard.
   */
  backToLobby(playerId) {
    if (playerId !== this.hostId || this.state === 'lobby') return;
    const early = this.state === 'playing' || this.state === 'loading';
    this.notice = early ? `${this.players.get(playerId)?.name || 'The host'} ended the game early. It doesn’t count on tonight’s scoreboard.` : null;
    this.runId++;
    clearTimeout(this.timer);
    this.state = 'lobby';
    this.game = null;
    this.loading = null;
    // Back in the lobby: everyone says they're ready again before the next game.
    for (const p of this.players.values()) Object.assign(p, { score: 0, streak: 0, lastPoints: 0, ready: false });
    this.broadcast();
  }

  /** A contributor's name: "Top Charts", a player in the room, or `gone` for someone who left. */
  nameOf(id, gone) {
    return id === CHARTS_ID ? 'Top Charts' : this.players.get(id)?.name || gone || 'someone who left';
  }

  schedule(fn, ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(fn, ms);
  }

  destroy() {
    this.destroyed = true;
    this.runId++;
    clearTimeout(this.timer);
    for (const p of this.players.values()) clearTimeout(p.dropTimer);
  }

  // ---------- snapshots ----------

  estimate(p) {
    const cap = (n) => n || 0; // library sizes as shown in the lobby (a game reads a random sample of each)
    const extra = (p.local?.length || 0) + (p.pasted?.ids.length || 0) + [...(p.deezer?.picks || []), ...(p.spotLists || [])].reduce((s, x) => s + cap(x.total), 0) + (p.deezer?.songs?.length || 0);
    if (!p.spotify) return extra;
    return extra + (p.sources.liked ? cap(p.sources.likedTotal) : 0) + p.sources.playlists.reduce((s, x) => s + cap(x.total), 0);
  }

  /** Everything one player's browser needs to draw the room. */
  view(forId) {
    const g = this.game;
    // This player's choice: Japanese names translated (romaji, English), or as they are.
    const translate = this.players.get(forId)?.translate !== false;
    const trOf = (round) => (translate && round?.tr) || null;

    // Who clicked first: 1, 2, 3… and how fast (answers are kept in the order they came in).
    // Ranked by click time (lag taken off), not by arrival: a far-away player who clicked first is first.
    const answerOrder = g && this.state === 'playing' && (g.phase === 'question' || g.phase === 'reveal')
      ? [...g.answers].sort(([, a], [, b]) => a.ms - b.ms || a.seq - b.seq).map(([id]) => id)
      : null;

    return {
      code: this.code,
      you: forId,
      translate,
      hostId: this.hostId,
      state: this.state,
      settings: this.settings,
      notice: this.notice,
      loading: this.loading,
      warnings: g?.warnings || [],
      mix: g?.mix || [],
      spotifyPausedUntil: spotifyPause.until > Date.now() ? spotifyPause.until : null,
      players: [...this.players.values()].map((p) => this.playerView(p, forId, answerOrder)),
      game: this.gameView(forId, trOf),
      final: this.finalView(forId, trOf),
      night: this.night.games ? { games: this.night.games, standings: this.nightStandings() } : null,
      nightResult: this.nightResult,
      serverNow: Date.now(),
    };
  }

  /** The round on screen, or null between games. trOf(round): its translations, for players who want them. */
  gameView(forId, trOf) {
    const g = this.game;
    const r = g && g.index >= 0 && g.index < g.rounds.length ? g.rounds[g.index] : null;
    if (this.state !== 'playing' || !r) return null;
    const reveal = g.phase === 'reveal';
    const tr = trOf(r);
    const shared = g.commonArtists ? sharedArtists(r.choices) : null;
    // Deezer often has an artist's Japanese titles in Latin letters only: next to those, a title in
    // Japanese (or with it in brackets) would give the answer away. Then all are in Latin letters, for everyone.
    const mixed = r.choices.some((c) => isJapanese(c.title) && r.choices.some((d) => !isJapanese(d.title) && sameArtist(artistsOf(c)[0], artistsOf(d)[0])));
    const titleOf = (c) => (mixed && r.tr?.titles.get(c.title)?.replace(` (${c.title})`, '')) || tr?.titles.get(c.title) || c.title;
    return {
      index: g.index,
      total: g.rounds.length,
      phase: g.phase,
      deadline: g.deadline,
      startedAt: g.startedAt,
      duration: this.settings.roundTime,
      audio: r.track.preview || null,
      spotifyUri: r.track.spotifyId && !g.clipsForAll ? `spotify:track:${r.track.spotifyId}` : null,
      deezerId: r.track.deezerId && !g.clipsForAll ? String(r.track.deezerId) : null,
      positionMs: r.positionMs || 0,
      clipOffsetMs: r.clipOffsetMs || 0,
      nextAudio: reveal ? g.rounds[g.index + 1]?.track.preview || null : null,
      speed: g.speed ? { ms: g.speed * 1000, plays: SPEED_PLAYS, gapMs: SPEED_GAP_MS } : null,
      // The song's emojis: for everyone (their screens show the others' reactions); the buttons
      // appear once they've answered.
      reactions: g.phase === 'question' || reveal ? g.reactions || [] : [],
      myChoice: g.answers.get(forId)?.choiceId || null,
      choices: r.choices.map((c, i) => ({
        id: c.id,
        title: g.commonArtists ? withoutFeat(titleOf(c)) : titleOf(c),
        artist: (shared ? shared[i] : artistsOf(c)).map((n) => tr?.names.get(n) || n).join(', '),
        // Who picked what: everyone at the reveal; during the song, only to players who have
        // already answered (they can't change it any more). The right answer stays hidden.
        ...((reveal || (g.phase === 'question' && g.answers.has(forId))) && {
          pickedBy: [...g.answers].filter(([, a]) => a.choiceId === c.id).map(([pid]) => pid),
        }),
        ...(reveal && { correct: c.correct }),
      })),
      reveal: reveal
        ? {
            track: { ...publicTrack(r.track, tr), inMyLiked: this.inLiked(forId, r.track), inMyPlaylists: this.inPlaylists(forId, r.track) },
            from: r.owners.map((id) => this.nameOf(id)),
            shared: r.owners.filter((o) => o !== CHARTS_ID).length > 1,
            holders: this.holdersOf(r.track), // everyone who has it, selected for the game or not
            results: Object.fromEntries([...g.answers].map(([pid, a]) => [pid, { points: a.points, correct: a.correct, ms: a.ms }])),
          }
        : null,
    };
  }

  /** One player, as `forId` sees them. answerOrder: who answered this song, fastest first (null outside a song). */
  playerView(p, forId, answerOrder) {
    const g = this.game;
    return {
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      spotify: p.spotify,
      audio: p.audio,
      ready: !!p.ready,
      connected: p.connected,
      score: p.score,
      streak: p.streak,
      lastPoints: p.lastPoints,
      sources: p.sources,
      // Songs from their own files: the list for themselves (to see and remove, in the lobby), a count for the others.
      ...(p.id === forId && { excludedCount: p.excluded?.size || 0 }), // songs they left out
      local: p.local?.length
        ? { count: p.local.length, image: p.local.find((t) => t.image)?.image || null, folders: localFolders(p.local), ...(p.id === forId && this.state === 'lobby' && { songs: p.local.map((t) => ({ key: t.key, title: t.title, artist: t.artists[0], image: t.image, keep: !!p.kept?.has(t.key) })) }) }
        : null,
      pasted: p.pasted ? { count: p.pasted.ids.length, status: p.pasted.status, image: p.pasted.image, reason: p.pasted.reason || null } : null,
      spotLists: p.spotLists || [], // Spotify playlists added by link
      deezer: p.deezer
        ? {
            profile: p.deezer.profile,
            picks: p.deezer.picks,
            // Single songs: a count for everyone (their names would spoil the game), the list for themselves.
            songCount: p.deezer.songs?.length || 0,
            songImage: p.deezer.songs?.find((t) => t.image)?.image || null,
            ...(p.id === forId && this.state === 'lobby' && { songs: (p.deezer.songs || []).map((t) => ({ id: t.id, title: t.title, artist: t.artists[0], image: t.image })) }),
            ...(p.id === forId && this.state === 'lobby' && { available: p.deezer.available }), // only you need your full list, and only to pick from it
          }
        : null,
      estimate: this.estimate(p),
      known: p.index?.songs || 0, // songs of their library read so far (for "who has this song")
      answered: !!(g && g.phase === 'question' && g.answers.has(p.id)),
      // Shown during the song too: it says when someone answered, never what.
      ...(answerOrder && g.answers.has(p.id)
        ? { answerRank: answerOrder.indexOf(p.id) + 1, answerMs: g.answers.get(p.id).ms }
        : { answerRank: null, answerMs: null }),
    };
  }

  /** The songs of the game that just ended and its awards, or null. */
  finalView(forId, trOf) {
    const g = this.game;
    if (this.state !== 'final' || !g) return null;
    return {
      tracks: g.rounds.map((x) => ({ ...publicTrack(x.track, trOf(x)), from: x.owners.map((id) => this.nameOf(id)), holders: this.holdersOf(x.track), inMyLiked: this.inLiked(forId, x.track), inMyPlaylists: this.inPlaylists(forId, x.track) })),
      bestOf: g.bestOf || [],
    };
  }

  broadcast() {
    for (const p of this.players.values()) {
      if (!p.sockets.size) continue;
      const v = this.view(p.id);
      for (const sid of p.sockets) this.deps.emit(sid, 'room:state', v);
    }
  }
}
