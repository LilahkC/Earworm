// Run with: npm test   (needs internet: uses Deezer's public API for clips)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { io as connect } from 'socket.io-client';
import { blend, pickBalanced } from '../lib/blend.js';
import { normalizeSpotifyTrack, trackKey, cleanTitle, extractTrackIds, shuffle } from '../lib/util.js';
import { SpotifyClient, spotifyPause, tokenHooks } from '../lib/spotify.js';
import { createRememberStore } from '../lib/remember.js';
import { resolvePreview, parseDeezerLink, deezerProfile, deezerCollectionTracks, artistTracks, lookupSpotifyIdsPublicly } from '../lib/deezer.js';
import { Room, makeChoices, COUNTDOWN_MS, REVEAL_MS, isSixSeven, bestOf } from '../lib/room.js';
import { isJapanese, romanizeKana, toEnglish, romanizeTitle } from '../lib/names.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Test servers keep remembered logins in a throwaway file, never in the project's .data folder.
const tmpFile = (name) => path.join(os.tmpdir(), `earworm-test-${process.pid}-${name}.json`);
process.env.EARWORM_REMEMBER_FILE = tmpFile('remember');
let failures = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  ok   ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 3).join('\n       ')}`);
  }
}

const T = (title, artist, extra = {}) => ({ key: trackKey(title, artist), title, artists: [artist], album: '', image: null, isrc: null, spotifyId: null, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEEZER_NONE = { parseLink: async () => null, profile: async () => ({}), collection: async () => ({}), tracks: async () => [], artistTracks: async () => [] };

// ---------------------------------------------------------------- unit

console.log('blend + parsing');

await test('cleanTitle strips feat/remaster suffixes', () => {
  assert.equal(cleanTitle('Song (feat. Someone)'), 'Song');
  assert.equal(cleanTitle('Song - 2011 Remaster'), 'Song');
  assert.equal(cleanTitle('Song - Live at Wembley'), 'Song');
  assert.equal(cleanTitle('Bad Guy'), 'Bad Guy');
  assert.equal(cleanTitle('Get Lucky (Radio Edit - feat. Pharrell Williams and Nile Rodgers)'), 'Get Lucky');
  assert.equal(cleanTitle('Hold On (Remastered 2009)'), 'Hold On');
  assert.equal(cleanTitle('Flower In A Hurricane (feat. Tame Impala) [From GTAVI: Original Score]'), 'Flower In A Hurricane');
  assert.equal(cleanTitle('Let It Go (From "Frozen")'), 'Let It Go');
  assert.equal(cleanTitle('(I Can’t Get No) Satisfaction'), '(I Can’t Get No) Satisfaction');
});

await test('normalizes both Spotify playlist item shapes, skips episodes/local', () => {
  const t = { type: 'track', id: 'x1', name: 'Hello', artists: [{ name: 'Adele' }], album: { name: '25', images: [{ url: 'u' }] }, external_ids: { isrc: 'GBBKS1500214' } };
  assert.equal(normalizeSpotifyTrack(t).isrc, 'GBBKS1500214');
  assert.equal(normalizeSpotifyTrack({ ...t, type: 'episode' }), null);
  assert.equal(normalizeSpotifyTrack({ ...t, is_local: true }), null);
  assert.equal(normalizeSpotifyTrack(null), null);
  const noIsrc = { ...t };
  delete noIsrc.external_ids;
  assert.equal(normalizeSpotifyTrack(noIsrc).isrc, null);
});

await test('reads song links copied from the Spotify app', () => {
  const pasted = [
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc',
    'https://open.spotify.com/intl-fr/track/0VjIjW4GlUZAMYd2vXMi3b',
    'spotify:track:7qiZfU4dY1lWllzX7mPBI3',
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', // duplicate
    'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', // not a song
  ].join('\r\n');
  assert.deepEqual(extractTrackIds(pasted), ['4cOdK2wGLETKBW3PvgPWqT', '0VjIjW4GlUZAMYd2vXMi3b', '7qiZfU4dY1lWllzX7mPBI3']);
  assert.deepEqual(extractTrackIds('hello'), []);
});

await test('looks pasted songs up one by one when the batch endpoint is refused', async () => {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  const calls = [];
  client.get = async (url) => {
    calls.push(url);
    if (url.startsWith('/tracks?')) throw Object.assign(new Error('403'), { status: 403 });
    const id = url.split('/').pop();
    if (id === 'B'.repeat(22)) throw Object.assign(new Error('404'), { status: 404 });
    return { type: 'track', id, name: `Song ${id[0]}`, artists: [{ name: 'Band' }], album: { name: 'LP', images: [] } };
  };
  const out = await client.tracksByIds(['A'.repeat(22), 'B'.repeat(22), 'C'.repeat(22), 'bad id']);
  assert.deepEqual(out.map((t) => t.title).sort(), ['Song A', 'Song C']);
  assert.equal(calls.filter((u) => u.startsWith('/tracks/')).length, 3, 'invalid ids are never requested');
});

await test('Japanese titles are told apart (never all one song)', () => {
  assert.notEqual(trackKey('夜に駆ける', 'YOASOBI'), trackKey('アイドル', 'YOASOBI'));
  assert.equal(trackKey('夜に駆ける', 'YOASOBI'), trackKey('夜に駆ける', 'yoasobi'));
  assert.notEqual(trackKey('がっこう', 'X'), trackKey('かっこう', 'X'), 'が and か differ');
  assert.equal(trackKey('Beyoncé & Jay-Z', 'X'), trackKey('beyonce and jay z', 'X'));
  const { pool } = blend([{ playerId: 'a', tracks: [T('夜に駆ける', 'YOASOBI'), T('アイドル', 'YOASOBI'), T('怪物', 'YOASOBI')] }]);
  assert.equal(pool.length, 3);
});

await test('blend dedupes across libraries and records owners', () => {
  const { pool } = blend([
    { playerId: 'a', tracks: [T('Hello', 'Adele'), T('Halo', 'Beyoncé')] },
    { playerId: 'b', tracks: [T('Hello - Remastered 2020', 'Adele'), T('Yellow', 'Coldplay')] },
  ]);
  assert.equal(pool.length, 3);
  assert.deepEqual(pool.find((t) => t.title === 'Hello').owners, ['a', 'b']);
});

await test('blend gives each contributor an equal share', () => {
  const big = Array.from({ length: 300 }, (_, i) => T(`Big ${i}`, `Artist ${i}`));
  const small = Array.from({ length: 10 }, (_, i) => T(`Small ${i}`, `Other ${i}`));
  const { order } = blend([{ playerId: 'big', tracks: big }, { playerId: 'small', tracks: small }], { preferShared: false });
  const first10 = order.slice(0, 10);
  assert.equal(first10.filter((t) => t.owners.includes('small')).length, 5);
  assert.equal(order.length, 310);
});

await test('shared songs come first, capped', () => {
  const shared = Array.from({ length: 8 }, (_, i) => T(`Shared ${i}`, 'Band'));
  const a = [...shared, ...Array.from({ length: 20 }, (_, i) => T(`A ${i}`, 'A'))];
  const b = [...shared, ...Array.from({ length: 20 }, (_, i) => T(`B ${i}`, 'B'))];
  const { order } = blend([{ playerId: 'a', tracks: a }, { playerId: 'b', tracks: b }], { preferShared: true, maxShared: 5 });
  assert.ok(order.slice(0, 5).every((t) => t.owners.length === 2));
  assert.equal(new Set(order.map((t) => t.key)).size, order.length, 'no duplicates');
});

console.log('balanced picking');

const lib = (owner, n, extra = []) => [...Array.from({ length: n }, (_, i) => T(`${owner} song ${i}`, `${owner} artist ${i}`)), ...extra];
const common = Array.from({ length: 30 }, (_, i) => T(`Common ${i}`, `Band ${i}`));
const countBy = (picked, f) => picked.reduce((m, t) => ((m[f(t)] = (m[f(t)] || 0) + 1), m), {});
const yes = async () => ({});

await test('2000 songs vs 70 songs: 5 rounds each out of 10, own songs first', async () => {
  for (let run = 0; run < 20; run++) {
    const { picked } = await pickBalanced(
      [{ playerId: 'me', tracks: lib('me', 2000, common) }, { playerId: 'friend', tracks: lib('friend', 40, common) }],
      { want: 10, isPlayable: yes },
    );
    assert.equal(picked.length, 10);
    assert.deepEqual(countBy(picked, (t) => t.drawnFor), { me: 5, friend: 5 });
    assert.ok(picked.every((t) => t.owners.length === 1), 'nobody needed songs in common');
    assert.equal(new Set(picked.map((t) => t.key)).size, 10);
  }
});

await test('rounds come mixed, not grouped by player', async () => {
  let grouped = 0;
  for (let run = 0; run < 30; run++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: lib('a', 50) }, { playerId: 'b', tracks: lib('b', 50) }], { want: 10, isPlayable: yes });
    const seq = picked.map((t) => t.drawnFor).join('');
    if (/^(a{5}b{5}|b{5}a{5})$/.test(seq)) grouped++;
  }
  assert.ok(grouped < 3, `grouped ${grouped}/30 times`);
});

await test('odd split: 3 players, 10 rounds → 3, 3, 4', async () => {
  const { picked } = await pickBalanced(['a', 'b', 'c'].map((id) => ({ playerId: id, tracks: lib(id, 30) })), { want: 10, isPlayable: yes });
  assert.deepEqual(Object.values(countBy(picked, (t) => t.drawnFor)).sort(), [3, 3, 4]);
});

await test('songs without a clip are skipped but the split holds', async () => {
  // half of the friend's songs have no clip
  const isPlayable = async (t) => (t.title.startsWith('friend') && Number(t.title.split(' ')[2]) % 2 ? null : {});
  const { picked } = await pickBalanced([{ playerId: 'me', tracks: lib('me', 500) }, { playerId: 'friend', tracks: lib('friend', 70) }], { want: 10, isPlayable });
  assert.deepEqual(countBy(picked, (t) => t.drawnFor), { me: 5, friend: 5 });
});

await test('a player with too few playable songs hands their rounds to the others', async () => {
  const { picked } = await pickBalanced([{ playerId: 'me', tracks: lib('me', 500) }, { playerId: 'friend', tracks: lib('friend', 2) }], { want: 10, isPlayable: yes });
  assert.equal(picked.length, 10);
  assert.deepEqual(countBy(picked, (t) => t.drawnFor), { me: 8, friend: 2 });
});

await test('"songs in common first" stays at most 20% of the game', async () => {
  for (let run = 0; run < 10; run++) {
    const { picked } = await pickBalanced(
      [{ playerId: 'me', tracks: lib('me', 200, common) }, { playerId: 'friend', tracks: lib('friend', 40, common) }],
      { want: 10, preferShared: true, isPlayable: yes },
    );
    assert.equal(picked.filter((t) => t.owners.length > 1).length, 2);
    assert.deepEqual(countBy(picked, (t) => t.drawnFor), { me: 5, friend: 5 });
    assert.ok(picked.slice(0, 2).every((t) => t.owners.length > 1), 'and they open the game');
  }
});

function pagedSpotify(total) {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  client.asked = [];
  client.get = async (url) => {
    const offset = Number(url.match(/offset=(\d+)/)?.[1] || 0);
    const limit = Number(url.match(/limit=(\d+)/)?.[1] || 50);
    client.asked.push(offset);
    const n = Math.max(0, Math.min(limit, total - offset));
    const items = Array.from({ length: n }, (_, i) => ({ track: { type: 'track', id: `t${offset + i}`, name: `Song ${offset + i}`, artists: [{ name: 'X' }] } }));
    return { items, total, limit, next: offset + limit < total ? 'next' : null };
  };
  return client;
}

await test('big Spotify lists: 4 blocks spread over the whole list, every song with the same chance', async () => {
  const reads = new Array(2000).fill(0);
  const runs = 400;
  for (let run = 0; run < runs; run++) {
    const client = pagedSpotify(2000);
    const out = await client.playlistTracks('p', 2000);
    assert.ok(client.asked.length === 4 || client.asked.length === 5, 'four requests (five when a block wraps past the end)');
    assert.ok(out.length >= 150 && out.length <= 200, `about 200 songs (two blocks can overlap a little): ${out.length}`);
    for (const t of out) reads[Number(t.spotifyId.slice(1))]++;
  }
  // Each song is read in about 10% of games (50 of every 500), the edges of each quarter too
  // (before, the last songs of each quarter were never read).
  for (const at of [0, 1, 499, 500, 999, 1500, 1999]) {
    assert.ok(reads[at] / runs > 0.04 && reads[at] / runs < 0.18, `song ${at} read in ${reads[at]} of ${runs} games`);
  }
  assert.equal(reads.filter((n) => n === 0).length, 0, 'no song is left out');
  const small = pagedSpotify(70);
  assert.equal((await small.liked(70)).length, 70, 'a 70-song list is read whole');
  const mid = pagedSpotify(180);
  assert.equal((await mid.liked(180)).length, 180, 'up to 200 songs: read whole');
  for (let run = 0; run < 10; run++) {
    const unknown = pagedSpotify(3000);
    const out = await unknown.liked(undefined);
    assert.ok(unknown.asked.length === 5 || unknown.asked.length === 6, 'size unknown: one request tells it, then 4 blocks');
    assert.ok(!out.some((t) => t.spotifyId === 't0') || unknown.asked.filter((o) => o === 0).length === 2, 'the first page only counts if a block lands there');
    assert.ok(out.length >= 150 && new Set(out.map((t) => t.spotifyId)).size === out.length, 'no duplicates');
  }
});

await test('one song per artist per game while other artists are left', async () => {
  // A library made of whole albums: 10 artists × 10 songs, in album order.
  const albums = Array.from({ length: 100 }, (_, i) => T(`Song ${i}`, `Artist ${Math.floor(i / 10)}`));
  for (let run = 0; run < 20; run++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: albums }], { want: 10, isPlayable: yes });
    assert.equal(new Set(picked.map((t) => t.artists[0])).size, 10, 'ten different artists');
  }
  const { picked } = await pickBalanced([{ playerId: 'a', tracks: albums.slice(0, 30) }], { want: 10, isPlayable: yes });
  assert.equal(picked.length, 10, 'only 3 artists: they come back rather than a short game');
  // Unplayable songs don't block their artist.
  const onlyOne = [T('Bad', 'Solo'), T('Good', 'Solo'), ...lib('o', 5)];
  for (let run = 0; run < 10; run++) {
    const { picked: p2 } = await pickBalanced([{ playerId: 'a', tracks: onlyOne }], { want: 6, isPlayable: async (t) => (t.title === 'Bad' ? null : {}) });
    assert.ok(p2.some((t) => t.title === 'Good'), 'Solo still gets in with its playable song');
  }
  // A second song by an artist beats a song from an earlier game.
  const songs = [T('A1', 'Ann'), T('A2', 'Ann'), T('B1', 'Bob')];
  const { picked: p3 } = await pickBalanced([{ playerId: 'a', tracks: songs }], { want: 2, isPlayable: yes, avoid: new Set([songs[2].key]) });
  assert.deepEqual(p3.map((t) => t.title).sort(), ['A1', 'A2']);
});

await test('“too many requests” fails fast instead of stalling the game', async () => {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 429, headers: { 'retry-after': '30' } });
  const t0 = Date.now();
  try {
    await assert.rejects(client.get('/me'), (e) => e.status === 429);
  } finally {
    globalThis.fetch = realFetch;
    spotifyPause.until = 0; // a 30 s pause would leak into the next tests
  }
  assert.ok(Date.now() - t0 < 1000, 'no 30-second wait');
});

console.log('wrong answers');

const wrongOnes = (choices) => choices.filter((c) => !c.correct);

await test('same album first, then same artist, from the libraries', () => {
  const answer = T('One More Time', 'Daft Punk', { album: 'Discovery' });
  const pool = [
    answer,
    T('Digital Love', 'Daft Punk', { album: 'Discovery' }),
    T('Aerodynamic', 'Daft Punk', { album: 'Discovery' }),
    T('Around the World', 'Daft Punk', { album: 'Homework' }),
    T('Da Funk', 'Daft Punk', { album: 'Homework' }),
    ...lib('other', 50),
  ];
  for (let run = 0; run < 20; run++) {
    const wrong = wrongOnes(makeChoices(answer, pool));
    assert.equal(wrong.length, 3);
    assert.ok(wrong.every((c) => c.artist === 'Daft Punk'), 'all by the same artist');
    const titles = wrong.map((c) => c.title);
    assert.ok(titles.includes('Digital Love') && titles.includes('Aerodynamic'), 'both album mates are used');
  }
});

await test('then the artist’s other songs that nobody has', () => {
  const answer = T('Rolling in the Deep', 'Adele', { album: '21' });
  const artistSongs = [T('Rolling in the Deep (Live)', 'Adele'), T('Hello', 'Adele'), T('Skyfall', 'Adele'), T('Someone Like You', 'Adele'), T('Easy On Me', 'Adele')];
  const pool = [answer, T('Set Fire to the Rain', 'Adele', { album: '21' }), ...lib('other', 50)];
  for (let run = 0; run < 20; run++) {
    const wrong = wrongOnes(makeChoices(answer, pool, artistSongs));
    assert.ok(wrong.every((c) => c.artist === 'Adele'));
    assert.ok(wrong.some((c) => c.title === 'Set Fire to the Rain'), 'the library song comes first');
    assert.ok(!wrong.some((c) => /Rolling in the Deep/.test(c.title)), 'never another version of the answer');
  }
});

await test('falls back to other artists only when the artist has nothing else', () => {
  const answer = T('Lonely Song', 'One Hit Wonder');
  const wrong = wrongOnes(makeChoices(answer, [answer, ...lib('other', 20)], []));
  assert.equal(wrong.length, 3);
  assert.equal(new Set(wrong.map((c) => c.title)).size, 3);
});

await test('wrong answers from the artist’s songs show exactly the answer’s artist name', () => {
  const answer = T('Lemon', 'Kenshi Yonezu');
  const artistSongs = [T('KICK BACK', '米津玄師'), T('Peace Sign', '米津玄師'), T('IRIS OUT', '米津玄師'), T('Lemon', '米津玄師')];
  const wrong = wrongOnes(makeChoices(answer, [answer, ...lib('other', 20)], artistSongs));
  assert.deepEqual(wrong.map((c) => c.artist), ['Kenshi Yonezu', 'Kenshi Yonezu', 'Kenshi Yonezu']);
  assert.ok(!wrong.some((c) => c.title === 'Lemon'), 'never the answer itself');
});

await test('a Japanese artist name still finds the artist on Deezer (via the English name)', async () => {
  const songs = await artistTracks({ title: 'Lemon', artists: ['米津玄師'], key: 'lemon|米津玄師' });
  assert.ok(songs.length >= 20, `found ${songs.length}`);
});

await test('artist songs that arrive after the game started are used for later rounds', async () => {
  const pick = (title, artist) => T(title, artist, { spotifyId: `${title}${artist}`.replace(/\W/g, '').padEnd(22, 'x').slice(0, 22) });
  const lib1 = [pick('Song A', 'Band A'), pick('Song B', 'Band B'), pick('Song C', 'Band C'), pick('Song D', 'Band D'), ...lib('filler', 20)];
  const slow = async (t) => {
    await sleep(5600); // later than the 5-second limit before the game starts
    return ['1', '2', '3', '4'].map((n) => T(`${t.artists[0]} hit ${n}`, t.artists[0]));
  };
  const room = new Room('SLW1', {
    emit: () => {},
    spotifyFor: () => ({ liked: async () => lib1, playlistTracks: async () => [] }),
    deezer: { ...DEEZER_NONE, artistTracks: slow },
    toEnglish: async (n) => n,
  });
  room.join({ id: 'a', name: 'A', spotify: true }, 'a');
  room.setAudio('a', 'spotify');
  room.setSources('a', { liked: true, likedTotal: lib1.length, playlists: [] });
  room.setSettings('a', { rounds: 5 });
  await room.start('a');
  const later = room.game.rounds[2];
  assert.equal(later.artistReady, false, 'not ready when the game started');
  await sleep(800);
  await room.refreshChoices(later);
  assert.ok(later.choices.every((c) => c.artist === later.track.artists[0]), later.choices.map((c) => c.artist).join(' / '));
  room.destroy();
});

await test('finds an artist’s songs on Deezer, by song id or by name', async () => {
  const byId = await artistTracks({ artists: ['Daft Punk'], deezerId: 3135553 });
  assert.ok(byId.length >= 20 && byId.every((t) => t.artists[0] === 'Daft Punk'));
  const byName = await artistTracks({ artists: ['Coldplay'] });
  assert.ok(byName.length >= 20 && byName.every((t) => t.artists[0] === 'Coldplay'));
  assert.deepEqual(await artistTracks({ artists: ['Qzxv Nobody Band 9431'] }), []);
});

console.log('Japanese artist names');

await test('kana-only names are romanized; kanji is left to MusicBrainz', () => {
  assert.equal(romanizeKana('あいみょん'), 'Aimyon');
  assert.equal(romanizeKana('ヨルシカ'), 'Yorushika');
  assert.equal(romanizeKana('がっこう'), 'Gakkou');
  assert.equal(romanizeKana('しゃちょう'), 'Shachou');
  assert.equal(romanizeKana('きゃりーぱみゅぱみゅ'), 'Kyariipamyupamyu');
  assert.equal(romanizeKana('米津玄師'), null);
  assert.ok(isJapanese('藤井風') && isJapanese('ヨルシカ') && !isJapanese('YOASOBI') && !isJapanese('Beyoncé'));
});

await test('Japanese titles become “Romaji (original)”, others stay as they are', async () => {
  assert.equal(await romanizeTitle('夜に駆ける'), 'Yoru ni Kakeru (夜に駆ける)');
  assert.equal(await romanizeTitle('アイドル'), 'Aidoru (アイドル)');
  assert.equal(await romanizeTitle('Lemon'), 'Lemon');
  assert.equal(await romanizeTitle('Shinunoga E-Wa'), 'Shinunoga E-Wa');
});

await test('a game shows Japanese titles as romaji (original) in choices, reveal and tracklist', async () => {
  const jp = (title, artist) => T(title, artist, { spotifyId: `${artist}${title}`.padEnd(22, 'x').slice(0, 22) });
  const lib1 = [jp('夜に駆ける', 'YOASOBI'), jp('アイドル', 'YOASOBI'), jp('怪物', 'YOASOBI'), jp('群青', 'YOASOBI'), jp('ハルジオン', 'YOASOBI')];
  const room = new Room('JPT1', {
    emit: () => {},
    spotifyFor: () => ({ liked: async () => lib1, playlistTracks: async () => [] }),
    deezer: { ...DEEZER_NONE },
    toEnglish: async (n) => n,
  });
  room.join({ id: 'a', name: 'A', spotify: true }, 'a');
  room.setAudio('a', 'spotify');
  room.setSources('a', { liked: true, likedTotal: 5, playlists: [] });
  room.setSettings('a', { rounds: 5 });
  await room.start('a');
  const shown = room.game.rounds.flatMap((r) => r.choices.map((c) => c.title));
  assert.ok(shown.every((t) => /^[A-Za-z].* \(.+\)$/.test(t)), shown.join(' / '));
  const r0 = room.game.rounds[0];
  assert.match(room.view('a').game.choices.find((c) => c.title.includes(r0.track.title)).title, /\(/);
  assert.ok(isJapanese(r0.track.title), 'the original title is kept for Spotify searches and saves');
  room.state = 'final';
  assert.ok(room.view('a').final.tracks.every((t) => /\(.+\)$/.test(t.title)), 'tracklist too');
  room.destroy();
});

await test('MusicBrainz gives the English name (real look-up)', async () => {
  assert.match(await toEnglish('藤井風'), /^(Fujii Kaze|Kaze Fujii)$/);
  assert.equal(await toEnglish('Daft Punk'), 'Daft Punk', 'non-Japanese names are left alone');
});

await test('a game shows Japanese artists in English, in choices, reveal and tracklist', async () => {
  const jp = (title, artist) => T(title, artist, { spotifyId: `${title}${artist}`.padEnd(22, 'x').slice(0, 22) });
  const libA = [jp('Lemon', '米津玄師'), jp('Kick Back', '米津玄師'), jp('Shinunoga E-Wa', '藤井風'), jp('Marigold', 'あいみょん'), jp('Yellow', 'Coldplay')];
  const english = { 米津玄師: 'Kenshi Yonezu', 藤井風: 'Fujii Kaze', あいみょん: 'Aimyon' };
  const room = new Room('JP01', {
    emit: () => {},
    spotifyFor: () => ({ liked: async () => libA, playlistTracks: async () => [] }),
    deezer: { ...DEEZER_NONE },
    toEnglish: async (n) => english[n] || n,
  });
  room.join({ id: 'a', name: 'A', spotify: true }, 'a');
  room.setAudio('a', 'spotify');
  room.setSources('a', { liked: true, likedTotal: 5, playlists: [] });
  room.setSettings('a', { rounds: 5 });
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  const shown = room.game.rounds.flatMap((r) => [...r.track.artists, ...r.choices.map((c) => c.artist)]);
  assert.ok(!shown.some(isJapanese), shown.join(' / '));
  assert.ok(shown.includes('Kenshi Yonezu') && shown.includes('Aimyon'));
  room.destroy();
});

// ---------------------------------------------------------------- clips

console.log('deezer');

await test('resolves a clip by ISRC', async () => {
  const hit = await resolvePreview(T('Blinding Lights', 'The Weeknd', { isrc: 'USUG11904206' }));
  assert.ok(hit?.preview?.startsWith('https://'), 'got preview');
});

await test('resolves a clip by artist + title when there is no ISRC', async () => {
  const hit = await resolvePreview(T('Rolling in the Deep', 'Adele'));
  assert.ok(hit?.preview, 'got preview');
});

await test('returns null for a song that does not exist', async () => {
  assert.equal(await resolvePreview(T('Zxqv Nonexistent Tune 9431', 'Nobody Qwerty')), null);
});

await test('reads Deezer links (profile, playlist, album, localized)', async () => {
  assert.deepEqual(await parseDeezerLink('https://www.deezer.com/fr/profile/5'), { kind: 'profile', id: '5' });
  assert.deepEqual(await parseDeezerLink('look https://deezer.com/playlist/1109890291?utm_source=x'), { kind: 'playlist', id: '1109890291' });
  assert.deepEqual(await parseDeezerLink('https://www.deezer.com/en-gb/album/302127'), { kind: 'album', id: '302127' });
  assert.equal(await parseDeezerLink('https://example.com/playlist/1'), null);
});

await test('reads a Deezer profile: Loved tracks first, public playlists', async () => {
  const res = await deezerProfile('5');
  assert.equal(res.profile.id, '5');
  assert.ok(res.playlists.length > 1);
  assert.equal(res.playlists[0].loved, true);
  assert.equal(res.playlists[0].name, 'Loved tracks');
  assert.ok((await deezerProfile('1')).error, 'missing profile gives a message');
});

await test('pages through a Deezer playlist and album', async () => {
  const pl = await deezerCollectionTracks('playlist', '1109890291', { max: 150 });
  assert.equal(pl.length, 100, 'Top France has 100 songs');
  assert.ok(pl.every((t) => t.deezerId && t.title && t.artists[0]));
  const album = await deezerCollectionTracks('album', '302127', { image: 'https://img/cover.jpg' });
  assert.ok(album.length >= 10);
  assert.equal(album[0].image, 'https://img/cover.jpg', 'album tracks get the album cover');
});

await test('big Deezer lists: blocks spread over the whole list, not always the first 100', async () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const index = Number(u.searchParams.get('index') || 0);
    const limit = Number(u.searchParams.get('limit') || 25);
    asked.push(index);
    const data = Array.from({ length: Math.min(limit, 5000 - index) }, (_, i) => ({ id: index + i + 1, title: `S${index + i}`, artist: { name: `A${index + i}` }, preview: 'https://clip' }));
    return new Response(JSON.stringify({ data, total: 5000, next: 'more' }));
  };
  try {
    let fromTop = 0;
    for (let run = 0; run < 6; run++) {
      asked.length = 0;
      const out = await deezerCollectionTracks('playlist', '1', { max: 200 });
      assert.ok(out.length >= 150 && out.length <= 200, `about 200 songs (two blocks can overlap a little): ${out.length}`);
      assert.ok(asked.length === 5 || asked.length === 6, 'one request for the size, then 4 blocks (one more when a block wraps past the end)');
      const blocks = asked.slice(1).sort((a, b) => a - b);
      const wraps = asked.length === 6;
      if (!wraps) blocks.forEach((o, i) => assert.ok(o >= i * 1250 && o < (i + 1) * 1250, `block ${i} starts inside its quarter (${o})`));
      if (!wraps && out.some((t) => t.deezerId <= 50) && blocks[0] > 50) fromTop++;
    }
    assert.equal(fromTop, 0, 'the first page read for the size is not kept');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('songs listed without a clip get one from their Deezer id', async () => {
  const fav = (await deezerCollectionTracks('playlist', '181356951', { max: 3 }))[0]; // a Loved tracks playlist
  const hit = await resolvePreview({ ...fav, preview: null });
  assert.ok(hit?.preview?.startsWith('https://'));
  assert.equal(hit.deezerId, fav.deezerId);
});

// ---------------------------------------------------------------- room with fake Spotify libraries

console.log('room (blended Spotify libraries)');

await test('blends two players’ libraries into a full game', async () => {
  const libs = {
    p1: [T('Rolling in the Deep', 'Adele'), T('Halo', 'Beyoncé'), T('Yellow', 'Coldplay'), T('Toxic', 'Britney Spears'), T('Umbrella', 'Rihanna')],
    p2: [T('Yellow', 'Coldplay'), T('Mr. Brightside', 'The Killers'), T('Seven Nation Army', 'The White Stripes'), T('Hey Ya!', 'Outkast'), T('Uptown Funk', 'Mark Ronson')],
  };
  const fakeClient = (pid) => ({ liked: async () => libs[pid], playlistTracks: async () => [] });
  const states = { p1: [], p2: [] };
  const room = new Room('TEST', {
    emit: (sid, ev, data) => states[sid]?.push(data),
    spotifyFor: (pid) => fakeClient(pid),
  });
  room.join({ id: 'p1', name: 'Ana', spotify: true }, 'p1');
  room.join({ id: 'p2', name: 'Ben', spotify: true }, 'p2');
  room.setSources('p1', { liked: true, likedTotal: 5, playlists: [] });
  room.setSources('p2', { liked: true, likedTotal: 5, playlists: [] });
  room.setSettings('p1', { rounds: 5, roundTime: 10, preferShared: true });
  room.setSettings('p2', { rounds: 20 }); // non-host: ignored
  assert.equal(room.settings.rounds, 5);

  await room.start('p1');
  assert.equal(room.state, 'playing', room.notice || '');
  const rounds = room.game.rounds;
  assert.equal(rounds.length, 5);
  assert.ok(rounds.some((r) => r.track.title === 'Yellow' && r.owners.length === 2), 'shared song picked first');
  for (const r of rounds) {
    assert.equal(r.choices.length, 4);
    assert.equal(r.choices.filter((c) => c.correct).length, 1);
    assert.ok(r.track.preview);
  }
  // nothing secret leaks before the reveal
  const v = room.view('p1');
  assert.equal(v.game.phase, 'countdown');
  assert.ok(v.game.choices.every((c) => !('correct' in c)));
  room.destroy();
});

console.log('room (audio modes)');

function audioRoom(libs, audio, searchTrack = async () => null) {
  const room = new Room('AUD1', {
    emit: () => {},
    spotifyFor: (pid) => ({ liked: async () => libs[pid] || [], playlistTracks: async () => [], searchTrack }),
  });
  for (const pid of Object.keys(audio)) {
    room.join({ id: pid, name: pid, spotify: true }, pid);
    room.setAudio(pid, audio[pid]);
    if (libs[pid]) room.setSources(pid, { liked: true, likedTotal: libs[pid].length, playlists: [] });
  }
  room.setSettings(Object.keys(audio)[0], { rounds: 5, roundTime: 15 });
  return room;
}
// Songs that exist on Spotify (they have ids) but have no Deezer clip.
const spotifyOnly = (owner) => Array.from({ length: 6 }, (_, i) =>
  T(`Qzxv Unreleased ${owner} ${i}`, `Nobody ${owner} ${i}`, { spotifyId: `sp${owner}${i}`, durationMs: 200_000 }));

await test('everyone on Spotify: songs without a clip still play, mid-song start positions', async () => {
  const room = audioRoom({ a: spotifyOnly('a'), b: spotifyOnly('b') }, { a: 'spotify', b: 'spotify' });
  room.setSettings('a', { startAt: 'middle' });
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.rounds.length, 5);
  const v = room.view('a');
  assert.match(v.game.spotifyUri, /^spotify:track:sp/);
  assert.equal(v.game.audio, null, 'no clip exists, Spotify only');
  const pos = room.game.rounds[0].positionMs;
  assert.ok(pos >= 50_000 && pos <= 90_000, `mid-song position (25–45% of 200 s), got ${pos}`);
  room.destroy();
});

await test('someone on clips: only songs with a clip are used', async () => {
  const real = [T('Rolling in the Deep', 'Adele', { spotifyId: 'x1' }), T('Yellow', 'Coldplay', { spotifyId: 'x2' }), T('Halo', 'Beyoncé', { spotifyId: 'x3' })];
  const room = audioRoom({ a: [...spotifyOnly('a'), ...real] }, { a: 'spotify', b: 'clips' });
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.rounds.length, 3);
  assert.ok(room.game.rounds.every((r) => r.track.preview && r.track.spotifyId));
  assert.ok(room.game.warnings.some((w) => /Only found 3/.test(w)));
  for (const who of ['a', 'b']) {
    const g = room.view(who).game;
    assert.equal(g.spotifyUri, null, 'the Spotify player hears the same clip, not another part of the song');
    assert.ok(g.audio);
  }
  room.destroy();
});

await test('Spotify and Deezer (extension) players: full songs for both, same start point', async () => {
  const real = [T('Rolling in the Deep', 'Adele', { spotifyId: 'x1', durationMs: 228_000 }), T('Yellow', 'Coldplay', { spotifyId: 'x2', durationMs: 266_000 }), T('Halo', 'Beyoncé', { spotifyId: 'x3', durationMs: 261_000 })];
  const room = audioRoom({ a: [...spotifyOnly('a'), ...real] }, { a: 'spotify', b: 'deezer' });
  room.setSettings('a', { startAt: 'middle' });
  assert.equal(room.players.get('b').audio, 'deezer');
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.clipsForAll, false, 'nobody on clips');
  assert.equal(room.game.rounds.length, 3, 'songs Deezer doesn’t have are left out');
  for (const who of ['a', 'b']) {
    const g = room.view(who).game;
    assert.match(g.spotifyUri, /^spotify:track:x/);
    assert.match(g.deezerId, /^[0-9]+$/, 'the Deezer player gets the song’s Deezer id');
    assert.ok(g.positionMs > 0, 'a mid-song start, the same for both');
  }
  room.setAudio('b', 'clips');
  room.destroy();
});

await test('a Deezer (extension) player alone: Top Charts in full, no Spotify needed', async () => {
  const room = audioRoom({}, { d: 'deezer' });
  room.setSettings('d', { charts: true });
  await room.start('d');
  assert.equal(room.state, 'playing', room.notice || '');
  const g = room.view('d').game;
  assert.equal(room.game.clipsForAll, false);
  assert.ok(g.deezerId && !g.spotifyUri);
  room.destroy();
});

await test('Top Charts songs get a Spotify id for full playback', async () => {
  let searched = 0;
  const room = audioRoom({}, { a: 'spotify' }, async () => ({ spotifyId: `found${++searched}`, durationMs: 180_000 }));
  room.setSettings('a', { charts: true, startAt: 'intro' });
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.ok(room.game.rounds.every((r) => r.track.spotifyId?.startsWith('found')));
  assert.equal(room.game.rounds[0].positionMs, 0, 'intro setting starts at 0');
  room.destroy();
});

const PASTE_SONGS = { ['a'.repeat(22)]: ['Rolling in the Deep', 'Adele'], ['b'.repeat(22)]: ['Yellow', 'Coldplay'], ['c'.repeat(22)]: ['Halo', 'Beyoncé'], ['d'.repeat(22)]: ['Toxic', 'Britney Spears'] };
const PASTE_LINKS = Object.keys(PASTE_SONGS).map((id) => `https://open.spotify.com/track/${id}`).join('\n');
const fromIds = (ids) => ids.filter((id) => PASTE_SONGS[id]).map((id) => T(PASTE_SONGS[id][0], PASTE_SONGS[id][1], { spotifyId: id }));

await test('pasted songs are looked up with the host’s Spotify login, and join the blend', async () => {
  let lookups = 0;
  let publicLookups = 0;
  const client = {
    liked: async () => [T('Mr. Brightside', 'The Killers', { spotifyId: 'k1' }), T('Hey Ya!', 'Outkast', { spotifyId: 'k2' })],
    playlistTracks: async () => [],
    tracksByIds: async (ids) => (lookups++, fromIds(ids)),
  };
  const room = new Room('PST1', {
    emit: () => {},
    spotifyFor: (pid) => (pid === 'host' ? client : null),
    publicLookup: async () => (publicLookups++, []),
  });
  room.join({ id: 'host', name: 'Host', spotify: true }, 'host');
  room.join({ id: 'guest', name: 'Gus', spotify: false }, 'guest');
  assert.deepEqual(room.addPasted('guest', PASTE_LINKS), { ok: true, added: 4, total: 4 });
  assert.equal(room.addPasted('guest', 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M').ok, false);
  await sleep(50);
  assert.equal(room.players.get('guest').pasted.status, 'ready');
  assert.equal(publicLookups, 0, 'no fallback needed');
  room.setSources('host', { liked: true, likedTotal: 2, playlists: [] });
  room.setSettings('host', { rounds: 5 });
  await room.start('host');
  assert.equal(room.state, 'playing', room.notice || '');
  const owners = new Set(room.game.rounds.flatMap((r) => r.owners));
  assert.ok(owners.has('guest') && owners.has('host'));
  assert.equal(lookups, 1);
  room.destroy();
});

await test('pasted songs: Spotify over its limit → public look-up instead; both failing → the real reason', async () => {
  const tooMany = { tracksByIds: async () => { throw Object.assign(new Error('429'), { status: 429 }); } };
  const ok = new Room('PST2', { emit: () => {}, spotifyFor: () => tooMany, publicLookup: async (ids) => fromIds(ids) });
  ok.join({ id: 'host', name: 'Host', spotify: true }, 'host');
  ok.join({ id: 'guest', name: 'Gus', spotify: false }, 'guest');
  ok.addPasted('guest', PASTE_LINKS);
  await sleep(50);
  assert.equal(ok.players.get('guest').pasted.status, 'ready');
  assert.equal(ok.players.get('guest').pasted.tracks.length, 4);
  ok.destroy();

  const bad = new Room('PST3', { emit: () => {}, spotifyFor: () => tooMany, publicLookup: async () => [] });
  bad.join({ id: 'host', name: 'Host', spotify: true }, 'host');
  bad.join({ id: 'guest', name: 'Gus', spotify: false }, 'guest');
  bad.addPasted('guest', PASTE_LINKS);
  await sleep(50);
  const pasted = bad.view('guest').players.find((p) => p.id === 'guest').pasted;
  assert.equal(pasted.status, 'error');
  assert.match(pasted.reason, /too many requests/);
  bad.setSettings('host', { rounds: 5, charts: true });
  await bad.start('host');
  assert.ok(bad.game.warnings.some((w) => /Gus’s music couldn’t be read \(pasted songs: Spotify says too many requests/.test(w)), bad.game.warnings.join(' / '));
  bad.destroy();
});

await test('no Spotify login in the room at all: pasted songs still work', async () => {
  const room = new Room('PST4', { emit: () => {}, spotifyFor: () => null, publicLookup: async (ids) => fromIds(ids) });
  room.join({ id: 'guest', name: 'Gus', spotify: false }, 'guest');
  room.addPasted('guest', PASTE_LINKS);
  await sleep(50);
  assert.equal(room.players.get('guest').pasted.status, 'ready');
  room.destroy();
});

await test('real public look-up: Spotify song links → title, artist and clip without any login', async () => {
  const found = await lookupSpotifyIdsPublicly(['4cOdK2wGLETKBW3PvgPWqT', '0VjIjW4GlUZAMYd2vXMi3b', 'zzzzzzzzzzzzzzzzzzzzzz']);
  const byId = Object.fromEntries(found.map((t) => [t.spotifyId, t]));
  assert.equal(byId['4cOdK2wGLETKBW3PvgPWqT']?.artists[0], 'Rick Astley');
  assert.equal(byId['0VjIjW4GlUZAMYd2vXMi3b']?.artists[0], 'The Weeknd');
  assert.equal(byId['4cOdK2wGLETKBW3PvgPWqT']?.title, 'Never Gonna Give You Up');
  assert.equal(byId['0VjIjW4GlUZAMYd2vXMi3b']?.title, 'Blinding Lights');
  assert.ok(found.every((t) => t.deezerId && t.preview && t.image), 'clips found on Deezer by artist + title');
  assert.equal(found.length, 2, 'unknown ids are skipped');
});

await test('Deezer: profile link adds Loved tracks, playlists toggle, songs reach the game', async () => {
  const fakeDeezer = {
    parseLink: parseDeezerLink,
    profile: async () => ({
      profile: { id: '42', name: 'Dee', image: null },
      playlists: [
        { id: '900', kind: 'playlist', name: 'Loved tracks', total: 3, image: null, loved: true },
        { id: '901', kind: 'playlist', name: 'Road trip', total: 2, image: null, loved: false },
      ],
    }),
    collection: async (kind, id) => ({ id, kind, name: 'Discovery', total: 14, image: null, loved: false }),
    tracks: async (kind, id) =>
      ({
        900: [T('Rolling in the Deep', 'Adele'), T('Yellow', 'Coldplay'), T('Halo', 'Beyoncé')],
        901: [T('Toxic', 'Britney Spears'), T('Umbrella', 'Rihanna')],
      })[id] || [],
  };
  const room = new Room('DZR1', { emit: () => {}, spotifyFor: () => null, deezer: fakeDeezer });
  room.join({ id: 'dee', name: 'Dee', spotify: false }, 'dee');
  assert.equal((await room.addDeezer('dee', 'https://www.deezer.com/track/3135553')).ok, false, 'single songs are refused');
  const res = await room.addDeezer('dee', 'https://www.deezer.com/fr/profile/42');
  assert.equal(res.ok, true);
  assert.deepEqual(room.players.get('dee').deezer.picks.map((x) => x.id), ['900'], 'Loved tracks picked by default');
  room.toggleDeezer('dee', '901');
  room.toggleDeezer('dee', 'nope'); // not on the profile: ignored
  assert.deepEqual(room.players.get('dee').deezer.picks.map((x) => x.id), ['900', '901']);
  await room.addDeezer('dee', 'https://www.deezer.com/album/302127');
  const v = room.view('dee').players[0];
  assert.equal(v.deezer.picks.length, 3);
  assert.ok(v.deezer.available, 'you see your own list');
  assert.equal(v.estimate, 3 + 2 + 14);
  room.toggleDeezer('dee', '302127'); // album removed again
  room.setSettings('dee', { rounds: 5 });
  await room.start('dee');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.ok(room.game.rounds.every((r) => r.owners.includes('dee')));
  room.destroy();
});

function threePlayerRoom(friendBFails) {
  const songs = (owner, n) => lib(owner, n).map((t) => ({ ...t, spotifyId: t.key.slice(0, 22) }));
  const libs = { me: songs('me', 2000), a: songs('a', 1000), b: songs('b', 1000) };
  const calls = [];
  const client = (pid) => ({
    liked: async () => { calls.push(pid); return shuffle(libs[pid]).slice(0, 100); },
    playlistTracks: async () => {
      calls.push(pid);
      if (pid === 'b' && friendBFails) throw Object.assign(new Error('429'), { status: 429 });
      return shuffle(libs[pid]).slice(0, 100);
    },
  });
  const room = new Room('MIX3', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE } });
  for (const id of ['me', 'a', 'b']) {
    room.join({ id, name: id.toUpperCase(), spotify: true }, id);
    room.setAudio(id, 'spotify'); // full songs: no clip lookups needed
  }
  room.setSources('me', { liked: false, playlists: [{ id: 'pm', name: 'Mine', total: 2000 }] });
  room.setSources('a', { liked: true, likedTotal: 1000, playlists: [] });
  room.setSources('b', { liked: false, playlists: [{ id: 'pb', name: 'Bs', total: 1000 }] });
  room.setSettings('me', { rounds: 10 });
  return { room, calls };
}

await test('3 players (2000 / 1000 / 1000 songs): 4-3-3 rounds, quickly', async () => {
  const { room } = threePlayerRoom(false);
  const t0 = Date.now();
  await room.start('me');
  assert.equal(room.state, 'playing', room.notice || '');
  const split = Object.fromEntries(room.game.mix.map((m) => [m.name, m.rounds]));
  assert.deepEqual(Object.values(split).sort(), [3, 3, 4]);
  assert.ok(room.game.rounds.every((r) => r.owners.length === 1));
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  assert.equal(room.view('me').mix.length, 3, 'players see the split');
  room.destroy();
});

await test('a friend whose Spotify refuses: loud warning, game goes on', async () => {
  const { room } = threePlayerRoom(true);
  await room.start('me');
  assert.equal(room.state, 'playing', room.notice || '');
  const split = Object.fromEntries(room.game.mix.map((m) => [m.name, m.rounds]));
  assert.equal(split.B, 0);
  assert.equal(split.ME + split.A, 10);
  assert.ok(room.game.warnings.some((w) => w.startsWith('⚠ B’s music couldn’t be read') && /too many requests/.test(w)), room.game.warnings.join(' / '));
  room.destroy();
});

await test('host removes a player in the lobby: gone with their songs, can’t be removed by others', () => {
  const room = new Room('KCK1', { emit: () => {}, spotifyFor: () => null, publicLookup: async (ids) => fromIds(ids) });
  room.join({ id: 'host', name: 'Host', spotify: false }, 'host');
  room.join({ id: 'eve', name: 'Eve', spotify: false }, 'eve');
  room.join({ id: 'bob', name: 'Bob', spotify: false }, 'bob');
  room.addPasted('eve', PASTE_LINKS);
  assert.equal(room.kick('bob', 'eve'), null, 'only the host can remove');
  assert.equal(room.kick('host', 'host'), null, 'the host can’t remove themself');
  assert.deepEqual(room.kick('host', 'eve'), ['eve'], 'returns their sockets to disconnect');
  assert.ok(!room.players.has('eve'));
  assert.ok(room.banned.has('eve'));
  assert.ok(!room.view('host').players.some((p) => p.id === 'eve'));
  room.destroy();
});

await test('host removes a player mid-game: their upcoming rounds are dropped', async () => {
  const { room } = threePlayerRoom(false);
  await room.start('me');
  const g = room.game;
  const before = g.rounds.length;
  const current = g.rounds[0];
  const theirLater = g.rounds.slice(1).filter((r) => r.track.drawnFor === 'b').length;
  room.kick('me', 'b');
  assert.equal(g.rounds[0], current, 'the round on screen stays');
  assert.equal(g.rounds.length, before - theirLater);
  assert.ok(g.rounds.slice(1).every((r) => r.track.drawnFor !== 'b'), 'no more songs from B');
  assert.ok(!g.mix.some((m) => m.name === 'B'));
  assert.ok(!room.view('me').players.some((p) => p.id === 'b'));
  room.destroy();
});

await test('everyone sees who clicked first, in order, but not what they picked', async () => {
  const { room } = threePlayerRoom(false);
  await room.start('me');
  await sleep(COUNTDOWN_MS + 100);
  assert.equal(room.game.phase, 'question');
  const choices = room.game.rounds[0].choices;
  room.answer('b', choices[0].id);
  await sleep(30);
  room.answer('me', choices[1].id);
  const live = room.view('a').players;
  const rank = Object.fromEntries(live.map((p) => [p.id, p.answerRank]));
  assert.deepEqual(rank, { me: 2, a: null, b: 1 });
  assert.ok(live.find((p) => p.id === 'me').answerMs >= live.find((p) => p.id === 'b').answerMs);
  assert.ok(room.view('a').game.choices.every((c) => !('pickedBy' in c)), 'picks stay hidden from players still guessing');
  const forB = room.view('b').game.choices;
  assert.deepEqual(forB.find((c) => c.id === choices[0].id).pickedBy, ['b'], 'once you’ve answered, you see who picked what…');
  assert.deepEqual(forB.find((c) => c.id === choices[1].id).pickedBy, ['me']);
  assert.ok(forB.every((c) => !('correct' in c)), '…but not the right answer');
  room.answer('a', choices[2].id); // last one: reveal
  const v = room.view('me');
  assert.equal(v.game.phase, 'reveal');
  assert.deepEqual(v.players.map((p) => [p.id, p.answerRank]).sort(), [['a', 3], ['b', 1], ['me', 2]]);
  room.destroy();
});

await test('a faster right answer always scores more, even against a long streak', async () => {
  const { room } = threePlayerRoom(false);
  await room.start('me');
  await sleep(COUNTDOWN_MS + 100);
  room.players.get('a').streak = 9; // on a roll
  const right = room.game.rounds[0].choices.find((c) => c.correct).id;
  room.answer('me', right, 0);
  await sleep(300);
  room.answer('a', right, 0);
  const ans = room.game.answers;
  assert.ok(ans.get('me').points > ans.get('a').points, `me ${ans.get('me').points} vs a ${ans.get('a').points}`);
  room.destroy();
});

await test('“Best of the game”: fastest, streak, buzzer, sharpest, 6.7 s, easiest, hardest, trickiest library', () => {
  const names = { a: 'Ann', b: 'Bob', c: 'Cy' };
  const R = (title, owner, results) => ({ track: T(title, `${title} artist`, { image: `https://img/${title}` }), owners: [owner], results });
  const ok = (id, ms, extra = {}) => ({ id, correct: true, ms, points: 900, ...extra });
  const no = (id, ms) => ({ id, correct: false, ms, points: 0 });
  const rounds = [
    R('One', 'a', [ok('b', 1200), ok('c', 2500), ok('a', 900)]),
    R('Two', 'a', [ok('b', 800), no('c', 3000), ok('a', 4000)]),
    R('Three', 'b', [no('a', 5000), no('c', 6000), no('b', 2000)]),
    R('Four', 'b', [ok('b', 700), no('a', 6700), ok('c', 6700, { sixSeven: true })]),
    R('Five', 'c', [ok('a', 3000)]),
    { track: T('Never played', 'X'), owners: ['a'] }, // game ended early: no results
  ];
  const list = bestOf(rounds, (id) => names[id]);
  const get = (key) => list.find((h) => h.key === key);
  assert.equal(get('fastest').who[0].name, 'Bob');
  assert.match(get('fastest').detail, /^0\.7 s on “Four”/);
  assert.equal(get('fastest').image, 'https://img/Four');
  assert.deepEqual(get('streak').who.map((p) => p.name).sort(), ['Ann', 'Bob'], 'both got rounds 1 and 2: a tie');
  assert.match(get('streak').detail, /^2 right in a row/);
  assert.deepEqual(get('buzzer').who.map((p) => p.name).sort(), ['Ann', 'Bob'], 'first right answer: Ann (1, 5), Bob (2, 4)');
  assert.match(get('buzzer').detail, /2 times/);
  assert.deepEqual(get('sharpest').who.map((p) => p.name).sort(), ['Ann', 'Bob']);
  assert.match(get('sixseven').detail, /Cy ×1/);
  assert.equal(get('easiest').detail, '“One” by One artist: 3 right, 1.5 s on average');
  assert.match(get('hardest').detail, /“Three”.*nobody got it/);
  assert.equal(get('library').who[0].name, 'Bob', 'Bob’s songs: the others got 1 of 4');
  assert.deepEqual(bestOf([{ track: T('x', 'y'), owners: ['a'] }], (id) => id), [], 'no round played: nothing');
  const solo = bestOf([R('Solo', 'a', [ok('a', 1000)])], (id) => names[id]);
  assert.ok(!solo.some((h) => ['buzzer', 'hardest', 'library'].includes(h.key)), 'alone: no awards that need others');
});

await test('“Best of”: the newer awards (average, last second, own goal, comeback, red herring…)', () => {
  const names = { a: 'Ann', b: 'Bob', c: 'Cy' };
  const choices = [{ id: 'a', title: 'Right one', correct: true }, { id: 'b', title: 'Decoy B' }, { id: 'c', title: 'Decoy C' }, { id: 'd', title: 'Decoy D' }];
  const R = (title, owners, results, missed = []) => ({ track: T(title, `${title} artist`, { image: `https://img/${title}` }), owners, choices, results, missed });
  const ok = (id, ms, points = 900) => ({ id, choiceId: 'a', correct: true, ms, points });
  const no = (id, ms, choiceId = 'b') => ({ id, choiceId, correct: false, ms, points: 0 });
  const rounds = [
    R('One', ['a'], [ok('a', 1000), ok('b', 2000), ok('c', 8000, 500)]),
    R('Two', ['a', 'b'], [no('a', 500), no('b', 3000), ok('c', 4000)]),
    R('Three', ['b'], [ok('a', 1200), ok('b', 2200), no('c', 5000, 'c')]),
    R('Four', ['c'], [ok('a', 1500), no('b', 2500, 'd'), ok('c', 3000)], []),
    R('Five', ['c'], [ok('c', 900, 980)], ['a', 'b']),
    R('Six', ['a'], [ok('c', 800, 980)], ['a', 'b']),
  ];
  const list = bestOf(rounds, (id) => names[id]);
  const get = (key) => list.find((h) => h.key === key);
  const who = (key) => get(key)?.who.map((p) => p.name).sort();
  assert.deepEqual(who('average'), ['Ann'], 'Ann 1.2 s per right answer');
  assert.deepEqual(who('lastsecond'), ['Cy']);
  assert.match(get('lastsecond').detail, /8\.0 s on “One”/);
  assert.deepEqual(who('trigger'), ['Ann'], 'wrong in 0.5 s');
  assert.deepEqual(who('owngoal'), ['Ann'], 'Ann missed “Two” and “Six”, her own');
  assert.match(get('owngoal').detail, /missed 2 of their own songs/);
  assert.deepEqual(who('herring'), ['Ann', 'Bob'], 'both took “Decoy B” on “Two”');
  assert.match(get('herring').detail, /Decoy B.*“Two”/);
  assert.ok(!get('split'), 'never 3 different answers on one song');
  const split = bestOf([R('Mixed', ['a'], [no('a', 900, 'b'), no('b', 900, 'c'), ok('c', 900)])], (id) => names[id]).find((h) => h.key === 'split');
  assert.match(split.detail, /“Mixed”.*3 different answers/);
  assert.deepEqual(who('common'), ['Ann', 'Bob']);
  assert.match(get('common').detail, /^both have “Two”/);
  assert.deepEqual(who('silent'), ['Ann', 'Bob'], 'no answer on the last two');
  assert.deepEqual(who('comeback'), ['Cy'], 'last at halfway, first at the end');
  assert.match(get('comeback').detail, /from 3rd at halfway to 1st/);
  assert.deepEqual(who('finish'), ['Cy']);
  assert.ok(list.every((h) => h.key && h.icon && h.title && Array.isArray(h.who) && typeof h.detail === 'string'), 'every award has what the end screen needs');
  assert.equal(new Set(list.map((h) => h.key)).size, list.length, 'no award twice');
});

await test('a right answer in 6.7 s is worth ×1.5', () => {
  assert.equal(isSixSeven(6700), true);
  assert.equal(isSixSeven(6660), true, 'shows as 6.7 s');
  assert.equal(isSixSeven(6740), true);
  assert.equal(isSixSeven(6600), false);
  assert.equal(isSixSeven(6760), false);
  assert.equal(isSixSeven(67000), false);
  const room = new Room('SIX7', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'a', name: 'A', spotify: false }, 'a');
  room.join({ id: 'b', name: 'B', spotify: false }, 'b');
  room.join({ id: 'c', name: 'C', spotify: false }, 'c');
  const choices = [{ id: 'r', correct: true }, { id: 'w', correct: false }];
  const startedAt = Date.now() - 6700;
  room.state = 'playing';
  room.game = { rounds: [{ choices, track: T('Song', 'Artist'), owners: ['a'] }], index: 0, phase: 'question', answers: new Map(), startedAt, deadline: startedAt + 15000 };
  room.answer('a', 'r');
  room.answer('b', 'w');
  const a = room.game.answers.get('a');
  const plain = Math.round(1000 - 500 * (a.ms / 15000));
  assert.equal(a.sixSeven, true);
  assert.equal(a.points, Math.round(plain * 1.5), `${a.ms} ms → ${a.points}`);
  assert.equal(room.game.answers.get('b').points, 0, 'a wrong answer at 6.7 s still scores nothing');
  room.destroy();
});

await test('a far-away player’s lag is taken off their answer time (up to 0.4 s)', async () => {
  const { room } = threePlayerRoom(false);
  await room.start('me');
  await sleep(COUNTDOWN_MS + 100);
  const choices = room.game.rounds[0].choices;
  const right = choices.find((c) => c.correct).id;
  room.answer('me', right, 0); // close by, arrives first
  await sleep(150);
  room.answer('a', right, 300); // clicked earlier, but its answer travelled 300 ms
  const ans = room.game.answers;
  assert.ok(ans.get('a').ms < ans.get('me').ms, `a: ${ans.get('a').ms} ms, me: ${ans.get('me').ms} ms`);
  assert.ok(ans.get('a').points > ans.get('me').points, 'faster click, more points');
  const rank = Object.fromEntries(room.view('b').players.map((p) => [p.id, p.answerRank]));
  assert.deepEqual([rank.a, rank.me], [1, 2], 'ranked by click, not by arrival');
  room.answer('b', right, 60_000); // a silly measure: only 0.4 s is taken off
  assert.ok(ans.get('b').ms >= ans.get('me').ms + 150 - 400 - 30, 'capped at 0.4 s');
  room.destroy();
});

console.log('♥ save, and who has each song');

await test('♥ save uses Spotify’s 2026 library endpoint, the old one only if that’s missing', async () => {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  let calls = [];
  client.request = async (method, url) => {
    calls.push(`${method} ${url}`);
    return {};
  };
  await client.saveTrack('4cOdK2wGLETKBW3PvgPWqT');
  assert.deepEqual(calls, ['PUT /me/library?uris=spotify%3Atrack%3A4cOdK2wGLETKBW3PvgPWqT'], 'new apps: /me/library only');

  calls = [];
  client.request = async (method, url) => {
    calls.push(`${method} ${url}`);
    if (url.startsWith('/me/library')) throw Object.assign(new Error('no such endpoint'), { status: 404 });
    return {};
  };
  await client.saveTrack('4cOdK2wGLETKBW3PvgPWqT');
  assert.deepEqual(calls, ['PUT /me/library?uris=spotify%3Atrack%3A4cOdK2wGLETKBW3PvgPWqT', 'PUT /me/tracks?ids=4cOdK2wGLETKBW3PvgPWqT'], 'older apps: falls back');

  client.request = async () => { throw Object.assign(new Error('Spotify 403 on /v1/me/library: Insufficient client scope'), { status: 403 }); };
  await assert.rejects(client.saveTrack('4cOdK2wGLETKBW3PvgPWqT'), /Insufficient client scope/, 'a real refusal is reported as is');
  await assert.rejects(client.saveTrack('bad id'));
});

await test('♥ save tells a login without the permission apart from a Spotify refusal', async () => {
  const withScope = (scope, saveTrack) => {
    const c = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6, scope }, 'id');
    c.liked = async () => [T('Rolling in the Deep', 'Adele', { spotifyId: 'a'.repeat(22) }), T('Yellow', 'Coldplay', { spotifyId: 'c'.repeat(22) }), T('Halo', 'Beyoncé', { spotifyId: 'h'.repeat(22) })];
    c.playlistTracks = async () => [];
    c.saveTrack = saveTrack;
    return c;
  };
  const play = async (client) => {
    const room = new Room('LIK2', { emit: () => {}, spotifyFor: () => client, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n });
    room.join({ id: 'me', name: 'Me', spotify: true }, 'me');
    room.setAudio('me', 'spotify');
    room.setSources('me', { liked: true, likedTotal: 3, playlists: [] });
    room.setSettings('me', { rounds: 5 });
    await room.start('me');
    room.state = 'final'; // jump to the end: every song is revealed
    const res = await room.likeTrack('me', 0);
    room.destroy();
    return res;
  };
  const old = await play(withScope('user-read-private streaming user-library-read', async () => {}));
  assert.match(old.error, /doesn’t include saving songs/);
  const refused = await play(withScope('user-library-read user-library-modify', async () => { throw Object.assign(new Error('Spotify 403 on /v1/me/library: Forbidden'), { status: 403 }); }));
  assert.match(refused.error, /Spotify refused to save it \(Spotify 403 on \/v1\/me\/library: Forbidden\)/);
  const ok = await play(withScope('user-library-read user-library-modify', async () => {}));
  assert.equal(ok.ok, true);
});

await test('♥ save: only revealed songs, only Spotify players, Deezer songs looked up first', async () => {
  const saved = [];
  const client = {
    liked: async () => [T('Rolling in the Deep', 'Adele', { spotifyId: 'a'.repeat(22) }), T('Halo', 'Beyoncé'), T('Yellow', 'Coldplay', { spotifyId: 'c'.repeat(22) })],
    playlistTracks: async () => [],
    searchTrack: async () => ({ spotifyId: 'f'.repeat(22) }),
    saveTrack: async (id) => saved.push(id),
  };
  const room = new Room('LIK1', { emit: () => {}, spotifyFor: (pid) => (pid === 'me' ? client : null), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n });
  room.join({ id: 'me', name: 'Me', spotify: true }, 'me');
  room.join({ id: 'guest', name: 'Gus', spotify: false }, 'guest');
  room.setAudio('me', 'spotify');
  room.setAudio('guest', 'spotify'); // a guest can't claim Spotify: stays on clips
  room.setSources('me', { liked: true, likedTotal: 3, playlists: [] });
  room.setSettings('me', { rounds: 5 });
  await room.start('me');
  assert.equal((await room.likeTrack('me', 0)).ok, false, 'not during the countdown');
  await sleep(COUNTDOWN_MS + 100);
  assert.match((await room.likeTrack('me', 0)).error, /Wait for the answer/);
  room.answer('me', room.game.rounds[0].choices[0].id);
  room.answer('guest', room.game.rounds[0].choices[0].id);
  assert.equal(room.game.phase, 'reveal');
  assert.match((await room.likeTrack('guest', 0)).error, /Log in with Spotify/);
  const res = await room.likeTrack('me', 0);
  assert.equal(res.ok, true, res.error);
  const id = room.game.rounds[0].track.spotifyId;
  assert.equal(saved.at(-1), id);
  assert.match(id, /^[A-Za-z0-9]{22}$/);
  room.destroy();
});

await test('♥ click again: the song comes back out of Liked Songs, and the game keeps up', async () => {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  let calls = [];
  client.request = async (method, url) => (calls.push(`${method} ${url}`), {});
  await client.unsaveTrack('4cOdK2wGLETKBW3PvgPWqT');
  assert.deepEqual(calls, ['DELETE /me/library?uris=spotify%3Atrack%3A4cOdK2wGLETKBW3PvgPWqT']);
  calls = [];
  client.request = async (method, url) => {
    calls.push(`${method} ${url}`);
    if (url.startsWith('/me/library')) throw Object.assign(new Error('gone'), { status: 410 });
    return {};
  };
  await client.unsaveTrack('4cOdK2wGLETKBW3PvgPWqT');
  assert.deepEqual(calls.at(-1), 'DELETE /me/tracks?ids=4cOdK2wGLETKBW3PvgPWqT', 'older apps: falls back');

  const songs = lib('s', 5).map((t, i) => ({ ...t, spotifyId: String(i).repeat(22) }));
  const library = new Set([songs[0].spotifyId, songs[1].spotifyId, songs[2].spotifyId, songs[3].spotifyId, songs[4].spotifyId].slice(0, 1));
  const fake = {
    liked: async () => [],
    playlistTracks: async () => [],
    likedAmong: async (ids) => new Set(ids.filter((x) => library.has(x))),
    saveTrack: async (x) => library.add(x),
    unsaveTrack: async (x) => library.delete(x),
  };
  // The songs come from a friend's playlist (songs from your own playlists get no ♥: see below).
  const friend = { liked: async () => [], playlistTracks: async () => songs, likedAmong: async () => new Set() };
  const room = new Room('LIK3', { emit: () => {}, spotifyFor: (pid) => (pid === 'friend' ? friend : fake), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  room.join({ id: 'me', name: 'Me', spotify: true }, 'me');
  room.join({ id: 'friend', name: 'Friend', spotify: true }, 'friend');
  room.setAudio('me', 'spotify');
  room.setAudio('friend', 'spotify');
  room.setSources('friend', { liked: false, playlists: [{ id: 'p', name: 'Mix', total: 5 }] });
  room.setSettings('me', { rounds: 5 });
  await room.start('me');
  room.state = 'final';
  const tracks = () => room.view('me').final.tracks;
  assert.ok(tracks().every((t) => !t.inMyPlaylists.length), 'not in my playlists');
  assert.ok(room.view('friend').final.tracks.every((t) => t.inMyPlaylists.includes('Mix')), 'the friend has them in “Mix”');
  const no = await room.likeTrack('friend', 0, true);
  assert.deepEqual([no.ok, no.error], [false, 'You already have it in one of your playlists.'], 'no ♥ for a song already in your playlists');
  const already = tracks().findIndex((t) => t.inMyLiked);
  assert.ok(already >= 0, 'a song already in Liked Songs shows as saved');
  const other = tracks().findIndex((t) => !t.inMyLiked);
  const id = room.game.rounds[other].track.spotifyId;

  assert.equal((await room.likeTrack('me', other, true)).liked, true);
  assert.ok(library.has(id) && tracks()[other].inMyLiked, 'saved, and shown as saved');
  assert.ok(tracks()[other].holders.find((h) => h.id === 'me').where.includes('Liked Songs'), '“Also in” follows');

  const res = await room.likeTrack('me', other, false);
  assert.deepEqual([res.ok, res.liked], [true, false]);
  assert.ok(!library.has(id) && !tracks()[other].inMyLiked, 'removed, and shown as not saved');
  assert.ok(!tracks()[other].holders.find((h) => h.id === 'me')?.where.includes('Liked Songs'));

  assert.equal((await room.likeTrack('me', already, false)).ok, true, 'songs liked before the game can be removed too');
  assert.ok(!library.has(room.game.rounds[already].track.spotifyId));
  room.destroy();
});

await test('who has each song: picked playlists, Liked Songs (1 request per game), Deezer, pasted', async () => {
  const lemon = T('Lemon', 'Kenshi Yonezu', { spotifyId: 'L'.repeat(22) });
  const halo = T('Halo', 'Beyoncé', { spotifyId: 'H'.repeat(22) });
  const yellow = T('Yellow', 'Coldplay', { spotifyId: 'Y'.repeat(22) });
  const toxic = T('Toxic', 'Britney Spears', { spotifyId: 'X'.repeat(22) });
  const umbrella = T('Umbrella', 'Rihanna', { spotifyId: 'U'.repeat(22) });
  let backgroundReads = 0;
  const likedChecks = [];
  const likedSets = { me: new Set(['L'.repeat(22)]), ana: new Set(['H'.repeat(22), 'Y'.repeat(22)]) };
  const client = (pid) => ({
    liked: async () => [],
    playlistTracks: async () => (pid === 'me' ? [lemon, halo, yellow, toxic, umbrella] : []),
    libraryPages: async function* () { backgroundReads++; },
    likedAmong: async (ids) => {
      likedChecks.push(pid);
      return new Set(ids.filter((id) => likedSets[pid]?.has(id)));
    },
  });
  const deezer = { ...DEEZER_NONE, pages: async function* () { yield [yellow]; } };
  const room = new Room('HAS1', { emit: () => {}, spotifyFor: client, deezer, indexPace: { spotify: 1, deezer: 1 }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  room.join({ id: 'me', name: 'Me', spotify: true }, 'me');
  room.join({ id: 'ana', name: 'Ana', spotify: true }, 'ana');
  room.join({ id: 'gus', name: 'Gus', spotify: false }, 'gus');
  for (const id of ['me', 'ana']) room.setAudio(id, 'spotify');
  room.setSources('me', { liked: false, playlists: [{ id: 'rt', name: 'Road trip', total: 5 }] });
  room.indexDeezerList(room.players.get('gus'), { id: '9', kind: 'playlist', name: 'Mix', loved: false });
  room.addPasted('gus', `https://open.spotify.com/track/${'L'.repeat(22)}`);
  room.setSettings('me', { rounds: 5 });
  room.hostId = 'me';
  await room.start('me');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(backgroundReads, 0, 'Spotify libraries are never read in the background');
  assert.deepEqual(likedChecks.sort(), ['ana', 'me'], 'one Liked Songs check per Spotify player per game');
  const who = (t) => Object.fromEntries(room.holdersOf(t).map((h) => [h.name, h.where.sort().join(', ')]));
  assert.deepEqual(who(halo), { Me: 'Road trip', Ana: 'Liked Songs' });
  assert.deepEqual(who(yellow), { Me: 'Road trip', Ana: 'Liked Songs', Gus: '“Mix” (Deezer)' });
  assert.deepEqual(who(lemon), { Me: 'Liked Songs, Road trip', Gus: 'pasted songs' });
  room.destroy();
});

await test('during a Spotify pause nothing is sent to Spotify, and everyone gets clips', async () => {
  const client = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('{}', { status: 429, headers: { 'retry-after': '8107' } }));
  try {
    await assert.rejects(client.get('/me'), /paused this app for 2 h 16/);
    await assert.rejects(client.get('/me/playlists'), /paused/);
    await assert.rejects(client.saveTrack('4cOdK2wGLETKBW3PvgPWqT'), /paused/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 1, 'only the first request reached Spotify');
  const room = new Room('PAU1', { emit: () => {}, spotifyFor: () => null });
  room.join({ id: 'a', name: 'A', spotify: false }, 'a');
  assert.ok(room.view('a').spotifyPausedUntil > Date.now(), 'the game shows the pause');
  room.destroy();
  spotifyPause.until = 0; // end the pretend pause for the next tests
});

await test('“Random” start: anywhere in the song, different every round, room left to guess', () => {
  const room = new Room('RND1', { emit: () => {}, spotifyFor: () => null });
  assert.equal(room.settings.startAt, 'random', 'Random is the default');
  room.join({ id: 'h', name: 'H', spotify: false }, 'h');
  const song = { durationMs: 200_000 };
  const latest = 200_000 - (15_000 + REVEAL_MS + 5000);
  const starts = Array.from({ length: 300 }, () => room.startPosition(song));
  assert.ok(starts.every((s) => s >= 0 && s <= latest), 'never too late to finish the round');
  assert.ok(Math.min(...starts) < latest * 0.15 && Math.max(...starts) > latest * 0.85, 'covers the whole song');
  assert.ok(new Set(starts).size > 250, 'a different point each time');
  const clips = Array.from({ length: 100 }, () => room.clipOffset());
  assert.ok(clips.every((c) => c >= 0 && c <= 30_000 - 15_000 - 3000) && new Set(clips).size > 50, 'clips start at random points too');
  room.setSettings('h', { startAt: 'intro' });
  assert.equal(room.startPosition(song), 0);
  assert.equal(room.clipOffset(), 0);
  room.setSettings('h', { startAt: 'middle' });
  assert.ok(room.startPosition(song) >= 50_000 && room.clipOffset() === 0);
  room.setSettings('h', { startAt: 'nonsense' });
  assert.equal(room.settings.startAt, 'middle', 'unknown values are ignored');
  room.destroy();
});

await test('no repeats: songs already played in the room come last', async () => {
  const songs = lib('x', 12);
  const avoid = new Set(songs.slice(0, 8).map((t) => t.key));
  for (let run = 0; run < 10; run++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: songs }], { want: 4, isPlayable: yes, avoid });
    assert.ok(picked.every((t) => !avoid.has(t.key)), 'only the 4 unplayed ones');
  }
  const { picked } = await pickBalanced([{ playerId: 'a', tracks: songs }], { want: 6, isPlayable: yes, avoid });
  assert.equal(picked.filter((t) => !avoid.has(t.key)).length, 4, 'played songs only fill in once fresh ones run out');
});

await test('600 pasted songs, 3 games in a row: never the same song twice', async () => {
  const ids = Array.from({ length: 600 }, (_, i) => `p${String(i).padStart(21, '0')}`);
  let looked = 0;
  const publicLookup = async (list) => {
    looked += list.length;
    return list.map((id) => ({ ...T(`Song ${id}`, `Artist ${id}`), spotifyId: id, deezerId: 1, preview: 'https://clip' }));
  };
  const room = new Room('NRP1', { emit: () => {}, spotifyFor: () => null, publicLookup, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n });
  room.join({ id: 'host', name: 'Host', spotify: false }, 'host');
  room.join({ id: 'gus', name: 'Gus', spotify: false }, 'gus');
  room.addPasted('gus', ids.map((id) => `https://open.spotify.com/track/${id}`).join('\n'));
  await sleep(50);
  room.setSettings('host', { rounds: 10 });
  const seen = new Set();
  for (let game = 0; game < 3; game++) {
    await room.start('host');
    assert.equal(room.state, 'playing', room.notice || '');
    for (const r of room.game.rounds) {
      assert.ok(!seen.has(r.track.key), `game ${game + 1} repeated ${r.track.title}`);
      seen.add(r.track.key);
    }
    room.backToLobby('host');
  }
  assert.equal(seen.size, 30);
  assert.ok(looked <= 20 * 4, `only new songs are looked up (${looked})`);
  room.destroy();
});

await test('“Avoid songs already played” is an option: on by default, off lets songs come back', async () => {
  const songs = lib('x', 6).map((t, i) => ({ ...t, spotifyId: String(i).repeat(22), deezerId: 1, preview: 'https://clip' }));
  const client = () => ({ liked: async () => songs, playlistTracks: async () => [], likedAmong: async () => new Set() });
  const room = new Room('NRP2', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  assert.equal(room.settings.noRepeats, true);
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.setSources('h', { liked: true, likedTotal: 6, playlists: [] });
  room.setSettings('h', { rounds: 5 });
  const play = async () => { await room.start('h'); assert.equal(room.state, 'playing', room.notice || ''); const keys = room.game.rounds.map((r) => r.track.key); room.backToLobby('h'); return keys; };
  const first = await play();
  const second = await play();
  assert.equal(second.filter((k) => first.includes(k)).length, 4, 'on: only 1 new song left, so 4 played ones fill in');
  room.setSettings('h', { noRepeats: false });
  assert.equal(room.settings.noRepeats, false);
  let overlap = 0;
  for (let i = 0; i < 5; i++) overlap += (await play()).filter((k) => first.includes(k)).length;
  assert.ok(overlap > 0, 'off: played songs are drawn like any other');
  room.setSettings('h', { noRepeats: 'nope' });
  assert.equal(room.settings.noRepeats, false, 'ignores bad values');
  room.destroy();
});

await test('rounds: any number from 1 to 50, typed by the host', async () => {
  const room = new Room('RN50', { emit: () => {}, spotifyFor: () => null });
  room.join({ id: 'h', name: 'H', spotify: false }, 'h');
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  for (const n of [37, 1, 50, 15]) {
    room.setSettings('h', { rounds: n });
    assert.equal(room.settings.rounds, n);
  }
  for (const bad of [0, 51, 12.5, '30', -3, null]) room.setSettings('h', { rounds: bad });
  assert.equal(room.settings.rounds, 15, 'out of range or not a whole number: ignored');
  room.setSettings('g', { rounds: 42 });
  assert.equal(room.settings.rounds, 15, 'only the host');
  room.destroy();
});

await test('a 50-round game: 3 players, 17-17-16, one song per artist, every Liked Songs check done', async () => {
  const many = (owner) => lib(owner, 300).map((t, i) => ({ ...t, spotifyId: `${owner}${String(i).padStart(21 - owner.length, '0')}x` }));
  const libs = { a: many('a'), b: many('b'), c: many('c') };
  const checked = [];
  const client = (pid) => ({
    liked: async () => libs[pid],
    playlistTracks: async () => [],
    likedAmong: async (ids) => (checked.push(ids.length), new Set()),
  });
  const room = new Room('RN51', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  for (const id of ['a', 'b', 'c']) {
    room.join({ id, name: id.toUpperCase(), spotify: true }, id);
    room.setAudio(id, 'spotify');
    room.setSources(id, { liked: true, likedTotal: 300, playlists: [] });
  }
  room.setSettings('a', { rounds: 50 });
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.rounds.length, 50);
  const per = countBy(room.game.rounds.map((r) => r.track), (t) => t.drawnFor);
  assert.deepEqual(Object.values(per).sort(), [16, 17, 17]);
  assert.equal(new Set(room.game.rounds.map((r) => r.track.key)).size, 50, 'no song twice');
  assert.deepEqual(checked, [50, 50, 50], 'each player’s check covers all 50 songs');
  room.destroy();

  const sc = new SpotifyClient({ accessToken: 'x', expiresAt: Date.now() + 1e6 }, 'id');
  const asked = [];
  sc.get = async (url) => {
    const n = decodeURIComponent(url).split('spotify:track:').length - 1;
    asked.push(n);
    return Array.from({ length: n }, (_, i) => i === 0);
  };
  const ids = Array.from({ length: 90 }, (_, i) => `q${String(i).padStart(21, '0')}`);
  const liked = await sc.likedAmong(ids);
  assert.deepEqual(asked, [40, 40, 10], 'Spotify takes 40 per request');
  assert.deepEqual([...liked], [ids[0], ids[40], ids[80]]);
});

await test('50 rounds from one player’s pasted songs alone', async () => {
  const ids = Array.from({ length: 600 }, (_, i) => `r${String(i).padStart(21, '0')}`);
  const publicLookup = async (list) => list.map((id) => ({ ...T(`Song ${id}`, `Artist ${id}`), spotifyId: id, deezerId: 1, preview: 'https://clip' }));
  const room = new Room('RN52', { emit: () => {}, spotifyFor: () => null, publicLookup, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  room.join({ id: 'h', name: 'H', spotify: false }, 'h');
  room.addPasted('h', ids.map((id) => `https://open.spotify.com/track/${id}`).join('\n'));
  await sleep(50);
  room.setSettings('h', { rounds: 50 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.rounds.length, 50, room.game.warnings.join(' '));
  room.destroy();
});

await test('a player without Spotify cannot claim full-song playback', () => {
  const room = new Room('AUD2', { emit: () => {}, spotifyFor: () => null });
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'g');
  room.setAudio('g', 'spotify');
  assert.equal(room.players.get('g').audio, 'clips');
  room.destroy();
});

// ---------------------------------------------------------------- full multiplayer over sockets

console.log('server (two players over Socket.IO, Top Charts)');

const PORT = 3099;
const env = { ...process.env, PORT: String(PORT), BASE_URL: `http://127.0.0.1:${PORT}`, SPOTIFY_CLIENT_ID: '', EARWORM_FAST_TIMERS: '1' };
const server = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
for (let i = 0; i < 50 && !serverLog.includes('running'); i++) await sleep(100);

async function client() {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/me`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const me = await res.json();
  const sock = connect(`http://127.0.0.1:${PORT}`, { extraHeaders: { cookie }, transports: ['websocket'] });
  const c = { sock, me, cookie, state: null, waiters: [] };
  sock.on('room:state', (s) => {
    c.state = s;
    c.waiters = c.waiters.filter((w) => !w(s));
  });
  return c;
}
const until = (c, pred, ms = 30000) =>
  new Promise((resolve, reject) => {
    if (c.state && pred(c.state)) return resolve(c.state);
    const t = setTimeout(() => reject(new Error(`timed out; last state ${c.state?.state}/${c.state?.game?.phase}`)), ms);
    c.waiters.push((s) => (pred(s) ? (clearTimeout(t), resolve(s), true) : false));
  });
const emit = (c, ev, data) => new Promise((r) => c.sock.emit(ev, data, r));

await test('pages and api respond', async () => {
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/r/ABCD`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/app.js`)).status, 200);
  const me = await (await fetch(`http://127.0.0.1:${PORT}/api/me`)).json();
  assert.equal(me.spotifyConfigured, false);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/library`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/api/spotify/token`)).status, 401);
  const covers = await (await fetch(`http://127.0.0.1:${PORT}/api/covers`)).json();
  assert.ok(Array.isArray(covers) && covers.length > 10 && covers.every((u) => u.startsWith('https://')), 'cover wall urls');
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/fx.js`)).status, 200);
});

await test('the server measures each player’s lag itself and credits it on answers', async () => {
  const far = await client();
  const near = await client();
  far.sock.on('net:ping', (ack) => setTimeout(ack, 300)); // 300 ms round trips
  near.sock.on('net:ping', (ack) => ack());
  const created = await emit(far, 'room:create', { name: 'Far' });
  await emit(near, 'room:join', { code: created.code, name: 'Near' });
  await until(far, (st) => st.players.length === 2);
  far.sock.emit('settings:set', { rounds: 1, roundTime: 10 });
  await until(far, (st) => st.settings.rounds === 1);
  near.sock.emit('ready:set', { ready: true });
  await until(far, (st) => st.players.every((p) => p.id === st.hostId || p.ready));
  await sleep(1800); // the server's first round trips
  far.sock.emit('game:start');
  const q = await until(far, (st) => st.game?.phase === 'question', 45000);
  await sleep(400); // a human-speed answer (times can't go below 0)
  far.sock.emit('answer', { choiceId: q.game.choices[0].id });
  near.sock.emit('answer', { choiceId: q.game.choices[1].id });
  const rv = await until(far, (st) => st.game?.phase === 'reveal');
  const fp = rv.players.find((p) => p.name === 'Far');
  const np = rv.players.find((p) => p.name === 'Near');
  assert.equal(fp.answerRank, 1, 'same click moment: the far one isn’t behind');
  const gap = np.answerMs - fp.answerMs;
  assert.ok(gap > 100 && gap < 220, `about 150 ms taken off (${gap})`);
  far.sock.disconnect();
  near.sock.disconnect();
});

await test('clock sync: the server answers time pings with its clock', async () => {
  const c = await client();
  const t0 = Date.now();
  const serverNow = await new Promise((resolve) => c.sock.emit('time:ping', resolve));
  assert.equal(typeof serverNow, 'number');
  assert.ok(serverNow >= t0 - 5 && serverNow <= Date.now() + 5);
  c.sock.disconnect();
});

await test('create, join, play 5 rounds, scores add up', async () => {
  const host = await client();
  const guest = await client();
  const created = await emit(host, 'room:create', { name: 'Host' });
  assert.ok(created.ok);
  assert.equal((await emit(guest, 'room:join', { code: 'ZZZZ', name: 'Guest' })).ok, false);
  assert.ok((await emit(guest, 'room:join', { code: created.code.toLowerCase(), name: 'Guest' })).ok);
  await until(host, (s) => s.players.length === 2);

  host.sock.emit('settings:set', { rounds: 5, roundTime: 10 });
  await until(guest, (s) => s.settings.rounds === 5);
  guest.sock.emit('game:start'); // not host: ignored
  await sleep(200);
  assert.equal(host.state.state, 'lobby');
  // The guest isn't ready yet: the host can't start.
  const early = await emit(host, 'game:start', {});
  assert.equal(early.ok, false);
  assert.match(early.error, /Guest/);
  await sleep(200);
  assert.equal(host.state.state, 'lobby');
  guest.sock.emit('ready:set', { ready: true });
  await until(host, (s) => s.players.find((p) => p.name === 'Guest')?.ready === true);
  assert.equal((await emit(host, 'game:start', {})).ok, true);

  let hostCorrect = 0;
  for (let i = 0; i < 5; i++) {
    const cd = await until(host, (s) => s.game?.phase === 'countdown' && s.game.index === i, 45000);
    const q = await until(host, (s) => s.game?.phase === 'question' && s.game.index === i, 45000);
    assert.equal(q.game.startedAt, cd.game.deadline, 'the round starts exactly when the countdown said');
    assert.ok(q.game.audio?.startsWith('https://'));
    assert.equal(q.game.choices.length, 4);
    host.sock.emit('answer', { choiceId: q.game.choices[0].id });
    await sleep(50);
    guest.sock.emit('answer', { choiceId: q.game.choices[1].id });
    const rv = await until(host, (s) => s.game?.phase === 'reveal' && s.game.index === i);
    const correct = rv.game.choices.find((c) => c.correct);
    assert.ok(correct, 'one correct answer revealed');
    assert.ok(rv.game.reveal.from.includes('Top Charts'));
    if (correct.id === q.game.choices[0].id) hostCorrect++;
    const hp = rv.players.find((p) => p.id === rv.you);
    assert.equal(hp.lastPoints > 0, correct.id === q.game.choices[0].id);
  }
  const fin = await until(host, (s) => s.state === 'final');
  assert.equal(fin.final.tracks.length, 5);
  assert.ok(fin.final.bestOf.length >= 1 && fin.final.bestOf.length <= 3, 'at most 3 awards at the end');
  const guestFin = await until(guest, (s) => s.state === 'final');
  assert.deepEqual(guestFin.final.bestOf, fin.final.bestOf, 'the same 3 for everyone');
  const hp = fin.players.find((p) => p.id === fin.you);
  assert.equal(hp.score > 0, hostCorrect > 0);

  host.sock.emit('game:lobby');
  const back = await until(guest, (s) => s.state === 'lobby' && s.players.every((p) => p.score === 0));
  assert.ok(back.players.every((p) => !p.ready), 'everyone says they’re ready again for the next game');

  // host leaves -> guest becomes host
  host.sock.emit('room:leave');
  const after = await until(guest, (s) => s.players.length === 1);
  assert.equal(after.hostId, after.you);
  host.sock.close();
  guest.sock.close();
});

server.kill();

// ---------------------------------------------------------------- Spotify login gate

console.log('server (Spotify required, fresh login each visit)');

const PORT2 = 3098;
const PUBLIC = 'https://example-tunnel.trycloudflare.com';
const server2 = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT2), BASE_URL: PUBLIC, SPOTIFY_CLIENT_ID: '0123456789abcdef0123456789abcdef', SPOTIFY_RELAY: '', EARWORM_FAST_TIMERS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log2 = '';
server2.stdout.on('data', (d) => (log2 += d));
for (let i = 0; i < 50 && !log2.includes('running'); i++) await sleep(100);

// raw request so we can send the Host header a tunnel would
const raw = (pathname, { method = 'GET', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT2, path: pathname, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
const asFriend = { host: 'example-tunnel.trycloudflare.com', 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7' };

await test('login always shows Spotify’s screen, cookie is not persistent', async () => {
  const r = await raw('/login?return=/r/ABCD', { headers: { host: `127.0.0.1:${PORT2}` } });
  assert.equal(r.status, 302);
  const u = new URL(r.headers.location);
  assert.equal(u.searchParams.get('show_dialog'), 'true');
  assert.equal(u.searchParams.get('redirect_uri'), `http://127.0.0.1:${PORT2}/callback`, 'host logs in through the fixed local address');
  const cookie = [].concat(r.headers['set-cookie'] || []).join(';');
  assert.ok(!/max-age|expires/i.test(cookie), `session cookie only: ${cookie}`);
});

await test('friends log in through the public link', async () => {
  const r = await raw('/login', { headers: asFriend });
  assert.equal(new URL(r.headers.location).searchParams.get('redirect_uri'), `${PUBLIC}/callback`);
});

await test('host sees setup info, friends don’t', async () => {
  const host = JSON.parse((await raw('/api/me', { headers: { host: `127.0.0.1:${PORT2}` } })).body);
  assert.equal(host.host, true);
  assert.equal(host.publicUrl, PUBLIC);
  assert.deepEqual(host.redirectUris, [`http://127.0.0.1:${PORT2}/callback`, `${PUBLIC}/callback`]);
  const friend = JSON.parse((await raw('/api/me', { headers: asFriend })).body);
  assert.equal(friend.host, false);
  assert.equal(friend.redirectUris, undefined);
});

await test('only the host computer can change the Spotify setup', async () => {
  const body = JSON.stringify({ clientId: 'ffffffffffffffffffffffffffffffff' });
  const json = { 'content-type': 'application/json' };
  assert.equal((await raw('/api/setup', { method: 'POST', headers: { ...asFriend, ...json }, body })).status, 403);
  const bad = await raw('/api/setup', { method: 'POST', headers: { host: `127.0.0.1:${PORT2}`, ...json }, body: JSON.stringify({ clientId: 'nope' }) });
  assert.equal(bad.status, 400);
});

await test('removed player is disconnected, told, and can’t rejoin; others can’t remove anyone', async () => {
  const join = async (name) => {
    const res = await fetch(`http://127.0.0.1:${PORT2}/api/me`);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const sock = connect(`http://127.0.0.1:${PORT2}`, { extraHeaders: { cookie }, transports: ['websocket'] });
    const c = { sock, state: null, kicked: false };
    sock.on('room:state', (s) => (c.state = s));
    sock.on('room:kicked', () => (c.kicked = true));
    return c;
  };
  const host = await join();
  const eve = await join();
  const bob = await join();
  const { code } = await new Promise((r) => host.sock.emit('room:create', { name: 'Host' }, r));
  await new Promise((r) => eve.sock.emit('room:join', { code, name: 'Eve' }, r));
  await new Promise((r) => bob.sock.emit('room:join', { code, name: 'Bob' }, r));
  await sleep(150);
  const eveId = eve.state.you;
  bob.sock.emit('player:kick', { id: eveId }); // not the host: ignored
  await sleep(150);
  assert.ok(host.state.players.some((p) => p.id === eveId));
  host.sock.emit('player:kick', { id: eveId });
  await sleep(150);
  assert.equal(eve.kicked, true, 'Eve is told');
  assert.ok(!host.state.players.some((p) => p.id === eveId), 'Eve is gone for everyone');
  assert.ok(!bob.state.players.some((p) => p.id === eveId));
  const again = await new Promise((r) => eve.sock.emit('room:join', { code, name: 'Eve' }, r));
  assert.equal(again.ok, false);
  assert.match(again.error, /removed you/);
  for (const c of [host, eve, bob]) c.sock.close();
});

await test('guests join without Spotify and paste their songs', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT2}/api/me`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const sock = connect(`http://127.0.0.1:${PORT2}`, { extraHeaders: { cookie }, transports: ['websocket'] });
  let state = null;
  sock.on('room:state', (s) => (state = s));
  const ack = await new Promise((r) => sock.emit('room:create', { name: 'Guest' }, r));
  assert.equal(ack.ok, true);
  const bad = await new Promise((r) => sock.emit('pasted:add', { text: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }, r));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /playlist link/);
  // real song links, nobody logged in to Spotify: found through the public look-up
  const good = await new Promise((r) => sock.emit('pasted:add', { text: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT\nhttps://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b' }, r));
  assert.deepEqual(good, { ok: true, added: 2, total: 2 });
  for (let i = 0; i < 50 && state.players.find((p) => p.id === state.you).pasted.status !== 'ready'; i++) await sleep(200);
  const me = state.players.find((p) => p.id === state.you);
  assert.equal(me.pasted.count, 2);
  assert.equal(me.pasted.status, 'ready', me.pasted.reason || '');
  sock.emit('pasted:clear');
  await sleep(100);
  assert.equal(state.players.find((p) => p.id === state.you).pasted, null);

  // Deezer, for real: a public profile link
  const dz = await new Promise((r) => sock.emit('deezer:add', { text: 'https://www.deezer.com/profile/5' }, r));
  assert.equal(dz.ok, true, dz.error);
  await sleep(100);
  const mine = state.players.find((p) => p.id === state.you).deezer;
  assert.equal(mine.picks[0].loved, true);
  assert.ok(mine.available.length > 1);
  sock.close();
});

server2.kill();

// ---------------------------------------------------------------- Spotify login relay

console.log('Spotify login relay (one fixed address in the dashboard)');

// The relay page's own script, run with a fake browser.
const relayHtml = fs.readFileSync(path.join(root, 'docs', 'callback', 'index.html'), 'utf8');
const relayScript = relayHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
function runRelay(search) {
  const out = { replaced: null, message: null };
  vm.runInNewContext(relayScript, {
    URLSearchParams,
    atob,
    location: { search, replace: (u) => (out.replaced = u) },
    document: { getElementById: () => ({ set innerHTML(v) { out.message = v; } }) },
  });
  return out;
}
const st = (origin) => `abc~${Buffer.from(origin).toString('base64url')}`;

await test('relay page forwards to Earworm addresses only', () => {
  const ok = runRelay(`?code=C0DE&state=${st('https://word-word-word.trycloudflare.com')}`);
  assert.equal(ok.replaced, `https://word-word-word.trycloudflare.com/callback?code=C0DE&state=${st('https://word-word-word.trycloudflare.com')}`);
  assert.ok(runRelay(`?code=x&state=${st('http://127.0.0.1:3000')}`).replaced.startsWith('http://127.0.0.1:3000/callback?'));
  assert.ok(runRelay(`?code=x&state=${st('https://earworm-x.onrender.com')}`).replaced);
  for (const bad of ['https://evil.example.com', 'https://trycloudflare.com.evil.io', 'javascript:alert(1)', 'http://10.0.0.5:3000']) {
    const r = runRelay(`?code=x&state=${st(bad)}`);
    assert.equal(r.replaced, null, bad);
    assert.match(r.message, /isn’t from an/);
  }
  assert.equal(runRelay('?code=x&state=nonsense').replaced, null);
});

const PORT3 = 3097;
const RELAY = 'https://relay.example/Earworm/callback/';
const server3 = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT3), BASE_URL: PUBLIC, SPOTIFY_CLIENT_ID: '0123456789abcdef0123456789abcdef', SPOTIFY_RELAY: RELAY, EARWORM_FAST_TIMERS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log3 = '';
server3.stdout.on('data', (d) => (log3 += d));
for (let i = 0; i < 50 && !log3.includes('running'); i++) await sleep(100);
const raw3 = (pathname, headers = {}) =>
  new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT3, path: pathname, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, headers: res.headers });
    }).on('error', reject);
  });

await test('everyone logs in through the one relay address, carrying their game address', async () => {
  const host = await raw3('/login', { host: `127.0.0.1:${PORT3}` });
  const hu = new URL(host.headers.location);
  assert.equal(hu.searchParams.get('redirect_uri'), RELAY);
  assert.equal(Buffer.from(hu.searchParams.get('state').split('~')[1], 'base64url').toString(), `http://127.0.0.1:${PORT3}`);
  const friend = await raw3('/login', asFriend);
  const fu = new URL(friend.headers.location);
  assert.equal(fu.searchParams.get('redirect_uri'), RELAY);
  assert.equal(Buffer.from(fu.searchParams.get('state').split('~')[1], 'base64url').toString(), PUBLIC);
  const me = JSON.parse(await (await fetch(`http://127.0.0.1:${PORT3}/api/me`)).text());
  assert.deepEqual(me.redirectUris, [RELAY]);
  assert.equal(me.relay, true);
});

await test('full chain: Spotify → relay page → back to the game, which accepts the login', async () => {
  const start = await raw3('/login', asFriend);
  const cookie = [].concat(start.headers['set-cookie'])[0].split(';')[0];
  const state = new URL(start.headers.location).searchParams.get('state');
  // Spotify sends the browser to the relay page; the relay page sends it back to the game.
  const target = runRelay(`?code=FAKE_CODE&state=${encodeURIComponent(state)}`).replaced;
  assert.ok(target.startsWith(`${PUBLIC}/callback?`));
  const back = await raw3(new URL(target).pathname + new URL(target).search, { ...asFriend, cookie });
  const error = new URL(back.headers.location, PUBLIC).searchParams.get('spotify_error') || '';
  assert.ok(!/expired/i.test(error), 'state accepted');
  assert.match(error, /Spotify login failed/, 'the fake code reached the real token exchange');
});

console.log('remembered logins');

// A fake browser for the relay pages: real WebCrypto, one localStorage per "browser".
const relayPage = (name) => fs.readFileSync(path.join(root, 'docs', name, 'index.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const newBrowser = () => {
  const store = new Map();
  return { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
};
async function runPage(name, search, storage) {
  const out = { replaced: null, message: null };
  vm.runInNewContext(relayPage(name), {
    URLSearchParams, URL, atob, btoa, TextEncoder, Uint8Array, crypto: globalThis.crypto, localStorage: storage,
    location: { search, replace: (u) => (out.replaced = u) },
    document: { getElementById: () => ({ set innerHTML(v) { out.message = v; } }) },
  });
  for (let i = 0; i < 50 && !out.replaced && !out.message; i++) await sleep(10);
  return out;
}

await test('the host signs its game addresses; its id checks out with browser crypto', async () => {
  const file = tmpFile('store1');
  const store = createRememberStore(file);
  const sig = store.signOrigin('https://a-b-c.trycloudflare.com');
  const key = await crypto.webcrypto.subtle.importKey('spki', Buffer.from(store.hostId, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const check = (origin) => crypto.webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(sig, 'base64url'), new TextEncoder().encode(`earworm-origin:${origin}`));
  assert.equal(await check('https://a-b-c.trycloudflare.com'), true);
  assert.equal(await check('https://evil.trycloudflare.com'), false);

  const k = 'k'.repeat(43);
  const id = store.remember(k, { accessToken: 'A', refreshToken: 'R', scope: 's', expiresAt: 1 }, { id: 'me', name: 'Me' });
  assert.equal(store.find(k).auth.refreshToken, 'R');
  assert.equal(store.find('x'.repeat(43)), null);
  assert.equal(store.remember('short', {}, {}), null, 'bad keys are refused');
  store.update(id, { accessToken: 'A2', refreshToken: 'R2', expiresAt: 2 });
  store.flush();
  const again = createRememberStore(file); // a restart
  assert.equal(again.hostId, store.hostId, 'same host id after a restart');
  assert.equal(again.find(k).auth.refreshToken, 'R2', 'refreshed tokens were kept');
  again.forget(id);
  again.flush();
  assert.equal(createRememberStore(file).find(k), null);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(k), 'only a hash of the key is stored');
  fs.rmSync(file, { force: true });
});

await test('refreshed Spotify tokens are reported (so remembered logins stay valid)', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 }), { status: 200 });
  let seen = null;
  tokenHooks.onRefresh = (auth) => (seen = { ...auth });
  try {
    const auth = { accessToken: 'old', refreshToken: 'r1', expiresAt: 0 };
    assert.equal(await new SpotifyClient(auth, 'id').token(), 'new');
    assert.equal(seen.refreshToken, 'rotated');
  } finally {
    globalThis.fetch = realFetch;
    tokenHooks.onRefresh = null;
  }
});

await test('relay pages: same key at login and on return, only for addresses the host signed', async () => {
  const store = createRememberStore(tmpFile('store2'));
  const origin = 'https://red-blue-green.trycloudflare.com';
  const state = ['abc', Buffer.from(origin).toString('base64url'), store.hostId, store.signOrigin(origin)].join('~');
  const browser = newBrowser();

  const login = await runPage('callback', `?code=C0DE&state=${state}`, browser);
  assert.ok(login.replaced.startsWith(`${origin}/callback?code=C0DE&state=`), login.replaced);
  const key = new URL(login.replaced).searchParams.get('ew_key');
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new URL((await runPage('callback', `?code=C1&state=${state}`, browser)).replaced).searchParams.get('ew_key'), key, 'same browser, same host: same key');
  const other = new URL((await runPage('callback', `?code=C2&state=${state}`, newBrowser())).replaced).searchParams.get('ew_key');
  assert.notEqual(other, key, 'another browser has its own key');

  const evil = 'https://evil-page-here.trycloudflare.com';
  const forged = ['abc', Buffer.from(evil).toString('base64url'), store.hostId, store.signOrigin(origin)].join('~');
  const stolen = await runPage('callback', `?code=C3&state=${forged}`, browser);
  assert.ok(stolen.replaced.startsWith(`${evil}/callback`) && !stolen.replaced.includes('ew_key'), 'an address the host didn’t sign gets no key');
  assert.ok(!(await runPage('callback', `?error=access_denied&state=${state}`, newBrowser())).replaced.includes('ew_key'), 'no key on a cancelled login');

  const newOrigin = 'https://next-launch-link.trycloudflare.com'; // the host's next launch
  const ask = (b, o, sigFor = o, ret = `${o}/r/ABCD`) =>
    runPage('remember', `?${new URLSearchParams({ host: store.hostId, origin: o, sig: store.signOrigin(sigFor), return: ret })}`, b);
  const back = await ask(browser, newOrigin);
  assert.equal(back.replaced, `${newOrigin}/r/ABCD#ew_remember=${key}`, 'next launch: the same key comes back');
  const firstVisit = (await ask(newBrowser(), newOrigin)).replaced;
  assert.ok(firstVisit.startsWith(`${newOrigin}/r/ABCD#ew_remember=`), firstVisit);
  assert.match(firstVisit.split('#ew_remember=')[1], /^[A-Za-z0-9_-]{43}$/, 'a first visit gets its own key too (for its name and Deezer music)');
  assert.ok(!firstVisit.endsWith(key));
  assert.equal((await ask(browser, evil, newOrigin)).replaced, `${evil}/r/ABCD#ew_remember=none`, 'unsigned address: no key');
  const offsite = await ask(browser, newOrigin, newOrigin, 'https://elsewhere.example/r/ABCD');
  assert.equal(offsite.replaced, null, 'never sends anyone to another site');
  assert.match(offsite.message, /isn’t from an/);
  const notEarworm = await ask(browser, 'https://evil.example', 'https://evil.example', 'https://evil.example/');
  assert.equal(notEarworm.replaced, null);
  fs.rmSync(tmpFile('store2'), { force: true });
});

await test('a remembered player opens the link and is logged in; “Log out” forgets them', async () => {
  const file = tmpFile('store3');
  const seed = createRememberStore(file);
  const key = 'Z'.repeat(43);
  seed.remember(key, { accessToken: 'still-valid', refreshToken: 'r', scope: 'streaming user-read-private', expiresAt: Date.now() + 3_600_000 }, { id: 'ana', name: 'Ana', image: null, product: 'premium' });
  seed.flush();
  const PORT4 = 3096;
  const server4 = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT4), BASE_URL: PUBLIC, SPOTIFY_CLIENT_ID: '0123456789abcdef0123456789abcdef', SPOTIFY_RELAY: RELAY, EARWORM_REMEMBER_FILE: file, EARWORM_FAST_TIMERS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log4 = '';
  server4.stdout.on('data', (d) => (log4 += d));
  try {
    for (let i = 0; i < 50 && !log4.includes('running'); i++) await sleep(100);
    const asFriend = { host: new URL(PUBLIC).host, 'cf-connecting-ip': '203.0.113.9' };
    const call = async (pathname, { cookie, body } = {}) => {
      const res = await fetch(`http://127.0.0.1:${PORT4}${pathname}`, {
        method: body ? 'POST' : 'GET',
        headers: { ...asFriend, ...(cookie && { cookie }), ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      return { cookie: cookie || res.headers.get('set-cookie')?.split(';')[0], json: await res.json() };
    };
    const first = await call('/api/me');
    const rem = first.json.remember;
    assert.ok(rem, 'someone is remembered here: the page asks the relay');
    assert.equal(rem.page, 'https://relay.example/Earworm/remember/');
    assert.equal(rem.origin, PUBLIC);
    assert.equal(rem.host, seed.hostId);
    const unknown = (await call('/api/remember', { body: { key: 'x'.repeat(43) } })).json;
    assert.deepEqual([unknown.ok, unknown.spotify], [true, false], 'an unknown key: a first visit, not logged in');
    assert.equal((await call('/api/remember', { body: { key: 'bad' } })).json.ok, false, 'not a key');
    assert.equal((await call('/api/remember', { cookie: first.cookie, body: { key } })).json.spotify, true);
    const me = (await call('/api/me', { cookie: first.cookie })).json;
    assert.equal(me.spotify?.name, 'Ana', 'logged in without Spotify’s screen');
    assert.equal(me.remembered, true);
    assert.equal(me.remember, null, 'logged in: nothing to look up');

    await call('/api/spotify/logout', { cookie: first.cookie, body: {} });
    await sleep(500); // saved to disk
    const fresh = await call('/api/me');
    assert.ok(fresh.json.remember, 'a new visit still gets its key');
    const back = (await call('/api/remember', { cookie: fresh.cookie, body: { key } })).json;
    assert.deepEqual([back.ok, back.spotify], [true, false], 'the Spotify login was forgotten after “Log out”');
    assert.equal((await call('/api/me', { cookie: fresh.cookie })).json.remember, null, 'key known: no second detour');
  } finally {
    server4.kill();
    fs.rmSync(file, { force: true });
  }
});

await test('players who join during a game count in the next game’s split', async () => {
  const withClips = (owner, n) => lib(owner, n).map((t, i) => ({ ...t, spotifyId: `${owner}${String(i).padStart(21, '0')}`.slice(0, 22), deezerId: 1, preview: 'https://clip' }));
  const libs = { h: withClips('h', 40), late: withClips('l', 40) };
  const spotifyFor = (pid) => ({ liked: async () => libs[pid] || [], playlistTracks: async () => [], likedAmong: async () => new Set() });
  const deezer = { ...DEEZER_NONE, tracks: async () => withClips('d', 40) };
  const room = new Room('LATE', { emit: () => {}, spotifyFor, deezer, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
  room.join({ id: 'h', name: 'Host', spotify: true }, 'h');
  room.setSources('h', { liked: true, likedTotal: 40, playlists: [] });
  room.setSettings('h', { rounds: 9 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  // Two friends arrive mid-game: one picks Spotify songs, one has remembered Deezer music.
  room.join({ id: 'late', name: 'Late', spotify: true }, 'late');
  room.setSources('late', { liked: true, likedTotal: 40, playlists: [] });
  room.join({ id: 'dz', name: 'Deez', spotify: false }, 'dz');
  await room.restoreDeezer('dz', { picks: [{ id: 'P1', kind: 'playlist', name: 'Mine', total: 40 }] });
  room.backToLobby('h');
  assert.ok(room.estimate(room.players.get('late')) > 0 && room.estimate(room.players.get('dz')) > 0, 'their music is there in the lobby');
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.deepEqual(room.game.mix.map((m) => [m.name, m.rounds]).sort(), [['Deez', 3], ['Host', 3], ['Late', 3]], '3 rounds each');
  room.destroy();
});

await test('the host can only start once everyone is ready', async () => {
  const room = new Room('RDY1', { emit: () => {}, spotifyFor: () => null, deezer: DEEZER_NONE });
  room.join({ id: 'h', name: 'Host', spotify: false }, 'h');
  assert.deepEqual(room.notReady(), [], 'alone: the host doesn’t wait for anyone');
  room.join({ id: 'a', name: 'Ann', spotify: false }, 'a');
  room.join({ id: 'b', name: 'Bob', spotify: false }, 'b');
  assert.equal(room.view('h').players.find((p) => p.id === 'a').ready, false);
  let res = room.startWhenReady('h');
  assert.equal(res.ok, false);
  assert.match(res.error, /Ann, Bob/);
  assert.equal(room.state, 'lobby');
  room.setReady('a', true);
  room.setReady('b', true);
  room.setReady('b', false); // changed their mind
  assert.match(room.startWhenReady('h').error, /^Waiting for Bob/);
  assert.equal(room.startWhenReady('a').ok, false, 'only the host starts');
  room.join({ id: 'c', name: 'Cat', spotify: false }, 'c');
  room.socketGone('c', 'c'); // someone who left isn't waited for
  assert.deepEqual(room.notReady().map((p) => p.id), ['b']);
  room.setReady('b', true);
  room.socketGone('b', 'b');
  room.join({ id: 'b', name: 'Bob', spotify: false }, 'b2'); // a page reload keeps "ready"
  assert.deepEqual(room.notReady(), []);
  assert.equal(room.view('a').players.find((p) => p.id === 'b').ready, true);
  room.destroy();
});

await test('Deezer music comes back as the player left it', async () => {
  const lists = [
    { id: 'L1', kind: 'playlist', name: 'Loved tracks', loved: true, total: 50 },
    { id: 'P2', kind: 'playlist', name: 'Road trip', total: 30 },
    { id: 'P3', kind: 'playlist', name: 'Chill', total: 20 },
  ];
  const deezer = { ...DEEZER_NONE, profile: async () => ({ profile: { id: '77', name: 'Gus on Deezer', image: null }, playlists: lists }) };
  const room = new Room('DZR9', { emit: () => {}, spotifyFor: () => null, deezer });
  room.join({ id: 'g', name: 'Gus', spotify: false }, 'g');
  await room.restoreDeezer('g', { profile: { id: '77', name: 'Gus on Deezer' }, picks: [lists[1], lists[2]] });
  const d = room.players.get('g').deezer;
  assert.deepEqual(d.picks.map((x) => x.id), ['P2', 'P3'], 'the same picks, not the default Loved tracks');
  assert.equal(d.available.length, 3, 'the profile’s lists are there to pick more');
  assert.deepEqual(room.deezerOf('g').picks.map((x) => x.id), ['P2', 'P3']);
  await room.restoreDeezer('g', { picks: [lists[0]] });
  assert.deepEqual(room.players.get('g').deezer.picks.map((x) => x.id), ['P2', 'P3'], 'never overwrites what’s already there');
  room.clearDeezer('g');
  assert.equal(room.deezerOf('g'), null);
  room.destroy();
});

await test('a guest’s name and Deezer playlist are back on the next launch, without pasting anything', async () => {
  const file = tmpFile('store5');
  const PORT5 = 3095;
  const start = () => {
    const srv = spawn(process.execPath, ['server.js'], {
      cwd: root,
      env: { ...process.env, PORT: String(PORT5), BASE_URL: PUBLIC, SPOTIFY_CLIENT_ID: '', SPOTIFY_RELAY: RELAY, EARWORM_REMEMBER_FILE: file, EARWORM_FAST_TIMERS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ready = new Promise((resolve) => srv.stdout.on('data', (d) => String(d).includes('running') && resolve()));
    return { srv, ready };
  };
  const asFriend = { host: new URL(PUBLIC).host, 'cf-connecting-ip': '203.0.113.9' };
  const visit = async (key) => {
    const res = await fetch(`http://127.0.0.1:${PORT5}/api/me`, { headers: asFriend });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    await fetch(`http://127.0.0.1:${PORT5}/api/remember`, { method: 'POST', headers: { ...asFriend, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
    const me = await (await fetch(`http://127.0.0.1:${PORT5}/api/me`, { headers: { ...asFriend, cookie } })).json();
    const sock = connect(`http://127.0.0.1:${PORT5}`, { extraHeaders: { cookie }, transports: ['websocket'] });
    const c = { sock, me, state: null, waiters: [] };
    sock.on('room:state', (st) => {
      c.state = st;
      c.waiters = c.waiters.filter((w) => !w(st));
    });
    return c;
  };
  const key = 'G'.repeat(43);
  let run = start();
  try {
    await run.ready;
    const first = await visit(key);
    assert.equal(first.me.name, '', 'a new guest: no name yet');
    assert.ok((await emit(first, 'room:create', { name: 'Gus' })).ok);
    const added = await emit(first, 'deezer:add', { text: 'https://www.deezer.com/playlist/1109890291' });
    assert.ok(added.ok, added.error);
    await sleep(500); // saved
    first.sock.disconnect();
    run.srv.kill();

    run = start(); // the host's next launch
    await run.ready;
    const next = await visit(key);
    assert.equal(next.me.name, 'Gus', 'the name is back: a room link joins straight away');
    assert.ok((await emit(next, 'room:create', {})).ok, 'no need to type the name');
    const st = await until(next, (x) => x.players[0]?.deezer?.picks?.length);
    assert.equal(st.players[0].deezer.picks[0].id, '1109890291', 'the Deezer playlist is back');
    next.sock.disconnect();
  } finally {
    run.srv.kill();
    fs.rmSync(file, { force: true });
  }
});

await test('login state carries the host id and its signature of the game address', async () => {
  const res = await raw3('/login', { host: new URL(PUBLIC).host, 'cf-connecting-ip': '203.0.113.9' });
  const state = new URL(res.headers.location).searchParams.get('state').split('~');
  assert.equal(state.length, 4);
  assert.equal(Buffer.from(state[1], 'base64url').toString(), PUBLIC);
  const key = await crypto.webcrypto.subtle.importKey('spki', Buffer.from(state[2], 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.webcrypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(state[3], 'base64url'), new TextEncoder().encode(`earworm-origin:${PUBLIC}`)));
});

server3.kill();
fs.rmSync(process.env.EARWORM_REMEMBER_FILE, { force: true });
console.log(failures ? `\n${failures} test(s) failed` : '\nall tests passed');
if (failures) console.log(serverLog);
process.exit(failures ? 1 : 0);
