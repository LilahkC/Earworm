// Run with: npm test   (needs internet: uses Deezer's public API for clips)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { io as connect } from 'socket.io-client';
import { blend, pickBalanced } from '../lib/blend.js';
import { normalizeSpotifyTrack, trackKey, cleanTitle, extractTrackIds, shuffle, random, spreadOffsets, sameArtist, sameSong } from '../lib/util.js';
import { SpotifyClient, spotifyPause, tokenHooks } from '../lib/spotify.js';
import { createRememberStore } from '../lib/remember.js';
import { createHistory, markHeard } from '../lib/history.js';
import { bringSaves, mergeRemembered, mergeHeard } from '../lib/saves.js';
import { resolvePreview, parseDeezerLink, deezerProfile, deezerCollectionTracks, artistTracks, lookupSpotifyIdsPublicly, normalizeDeezerTrack, deezerSearch, deezerCollection, deezerListPage } from '../lib/deezer.js';
import { Room, makeChoices, sharedArtists, withoutFeat, COUNTDOWN_MS, REVEAL_MS, bestOf, localTrack, publicTrack, REACTION_POOL, REACTIONS_SHOWN, CHAT_KEEP, CHAT_MAX, NIGHT_BEST_OF_SHOWN } from '../lib/room.js';
import { LibraryIndex } from '../lib/libindex.js';
import { createLocalStore, cleanLocalSong, kindOf } from '../lib/localsongs.js';
import { fromFileName, readTags } from '../public/localfiles.js';
import { isJapanese, romanizeKana, toEnglish, romanizeTitle } from '../lib/names.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Test servers keep remembered logins in a throwaway file, never in the project's .data folder.
const tmpFile = (name) => path.join(os.tmpdir(), `earworm-test-${process.pid}-${name}.json`);
process.env.EARWORM_REMEMBER_FILE = tmpFile('remember');
process.env.EARWORM_HISTORY_FILE = tmpFile('heard');
// Clips uploaded from players' files: a throwaway folder too.
process.env.EARWORM_LOCAL_DIR = path.join(os.tmpdir(), `earworm-test-${process.pid}-local`);
process.env.EARWORM_SAVE_DIR = path.join(os.tmpdir(), `earworm-test-${process.pid}-saves`); // whatever isn't covered by the three above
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
    const id = url.split('?')[0].split('/').pop();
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
    assert.equal(out.length, 200, 'four separate blocks');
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

await test('the next games read other parts of a big list, each song once before any comes back', async () => {
  const client = pagedSpotify(1000);
  for (let round = 0; round < 3; round++) {
    const seen = new Map();
    for (let game = 0; game < 5; game++) for (const t of await client.playlistTracks('p', 1000)) seen.set(t.spotifyId, (seen.get(t.spotifyId) || 0) + 1);
    assert.equal(seen.size, 1000, 'five games of 200: the whole list');
    assert.ok([...seen.values()].every((n) => n === 1));
  }
  // Another login's list at the same address, and a list that changed size: their own decks.
  const other = pagedSpotify(1000);
  await other.liked(1000);
  await client.liked(430);
  assert.equal((await client.liked(460)).length, 200);
  assert.equal(spreadOffsets(201, 4).length, 4);
  // Two launches (no memory in common) don't deal the same blocks.
  const deals = new Set(Array.from({ length: 200 }, () => spreadOffsets(5000, 4).join()));
  assert.ok(deals.size > 190, `${deals.size} different deals out of 200`);
});

await test('random(): from 0 to 1, evenly spread', () => {
  const tenths = new Array(10).fill(0);
  for (let i = 0; i < 50_000; i++) {
    const x = random();
    assert.ok(x >= 0 && x < 1);
    tenths[Math.floor(x * 10)]++;
  }
  assert.ok(tenths.every((n) => n > 4600 && n < 5400), tenths.join());
});

await test('the pool changes between games, also for a list read whole, and nobody runs dry', async () => {
  const contribs = ['a', 'b'].map((playerId) => ({ playerId, tracks: lib(playerId, 150) }));
  let lastPool = new Set();
  for (let game = 0; game < 12; game++) {
    const { picked, gamePool } = await pickBalanced(contribs, { want: 10, isPlayable: async () => ({}), lastPool });
    assert.equal(gamePool.size, 100);
    assert.ok(![...gamePool].some((k) => lastPool.has(k)), 'none of the last game’s songs');
    assert.ok(picked.every((t) => gamePool.has(t.key)));
    lastPool = gamePool;
  }
  // A small library is all in the last pool: it plays all the same.
  const small = [{ playerId: 'a', tracks: lib('a', 8) }];
  const first = await pickBalanced(small, { want: 8, isPlayable: async () => ({}) });
  assert.equal((await pickBalanced(small, { want: 8, isPlayable: async () => ({}), lastPool: first.gamePool })).picked.length, 8);
  // Most of the pool can't be played: the draw goes on further down the line.
  const { picked } = await pickBalanced([contribs[0]], { want: 10, isPlayable: async (t) => (Number(t.title.match(/\d+/)?.[0]) % 10 === 0 ? {} : null) });
  assert.equal(picked.length, 10);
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

await test('a title that only starts like another isn’t the same song', () => {
  for (const [a, b] of [['Stay', 'Stay Tonight'], ['Fire', 'Fireworks'], ['LION', 'Lionheart'], ['HER', 'Here I Am'], ['Drive', 'Drive By'], ['Psycho', 'Psycho Killer']]) {
    assert.equal(sameSong(a, b) || sameSong(b, a), false, `${a} / ${b}`);
  }
  for (const [a, b] of [['Pilé', 'Pilé (Gospel)'], ['One More Time', 'One More Time - Radio Edit'], ['Fantastic (from the series Arcane League of Legends)', 'Fantastic'], ['Hero ~希望の歌~', 'HERO'], ['Hero -Kibou no Uta-', 'Hero'], ['Sucker (feat. X)', 'Sucker'], ['Watch: The Song', 'Watch'], ['No Promises to Keep - Loveless Ver.', 'No Promises to Keep'], ['Don’t Start Now', "Don't Start Now"], ['夜に駆ける', '夜に駆ける (THE FIRST TAKE)']]) {
    assert.equal(sameSong(a, b) && sameSong(b, a), true, `${a} / ${b}`);
  }
});

await test('Japanese titles are translated even when an artist’s name takes long to look up', async () => {
  const songs = ['花束', '共犯', '告白', '結び'].map((title, i) => ({ ...T(title, i ? 'Latin name' : '遅い名前'), spotifyId: `j${String(i).padStart(21, '0')}`, deezerId: i + 1, preview: 'https://clip' }));
  const latin = ['Yoru', 'Asa', 'Hiru'].map((t) => T(t, 'x'));
  const room = new Room('JPSL', {
    emit: () => {}, spotifyFor: () => null,
    publicLookup: async (list) => songs.filter((s) => list.includes(s.spotifyId)),
    deezer: { ...DEEZER_NONE, artistTracks: async () => latin },
    toEnglish: () => new Promise(() => {}), // the name service never answers
    romanizeTitle: async (t) => (isJapanese(t) ? `Romaji ${songs.findIndex((s) => s.title === t)} (${t})` : t),
  });
  for (const id of ['yes', 'no']) room.join({ id, name: id, spotify: false }, id);
  room.setTranslate('no', false);
  room.addPasted('yes', songs.map((s) => `https://open.spotify.com/track/${s.spotifyId}`).join('\n'));
  await sleep(50);
  room.setSettings('yes', { rounds: 4 });
  room.setReady('no', true);
  await room.start('yes');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.ok(room.game.rounds.every((r) => /^Romaji \d \(/.test(r.tr?.titles.get(r.track.title))), 'every title, not only those of later rounds');
  // The same song under Deezer's spelling isn't a wrong answer.
  for (let i = 0; i < 20; i++) assert.ok(!makeChoices({ ...T('共犯', 'x'), romaji: 'Kyōhan' }, [], [...latin, T('Kyohan', 'x'), T('Kyohan (Live)', 'x')]).some((c) => /kyohan/i.test(c.title)));
  // Only the answer is in Japanese: nothing may give it away, whoever looks.
  const r = room.game.rounds[room.game.index];
  r.choices = makeChoices(r.track, [], latin);
  for (const id of ['yes', 'no']) {
    const titles = room.view(id).game.choices.map((c) => c.title);
    assert.ok(titles.every((t) => !isJapanese(t)), `${id}: ${titles.join(', ')}`);
  }
  // All of them in Japanese: as each player wants them.
  r.choices = songs.map((s, i) => ({ id: 'abcd'[i], title: s.title, artist: 'x', artists: ['x'], correct: !i }));
  r.tr.titles = new Map(songs.map((s, i) => [s.title, `Romaji ${i} (${s.title})`]));
  assert.equal(room.view('yes').game.choices[1].title, 'Romaji 1 (共犯)');
  assert.equal(room.view('no').game.choices[1].title, '共犯');
  room.destroy();
});

await test('a Japanese title that Deezer writes in Latin letters finds its clip', async () => {
  for (const [title, artist, s, is] of [['花束', 'back number', 286, /hanataba/i], ['しわあわせ', 'Vaundy', 274, /shiwaawase/i], ['夜の踊り子', 'sakanaction', 303, /odoriko/i]]) {
    const hit = await resolvePreview(T(title, artist, { durationMs: s * 1000 }));
    assert.ok(hit?.preview, title);
    const found = await (await fetch(`https://api.deezer.com/track/${hit.deezerId}`)).json();
    assert.match(found.title, is);
    assert.ok(Math.abs(found.duration - s) <= 3, `${title}: the studio version (${found.duration} s)`);
  }
});

await test('pasted links: several artists are several names, a name with a comma stays one', async () => {
  const [one, many] = await lookupSpotifyIdsPublicly(['5hVghJ4KaYES3BFUATCYn0', '6habFhsOp2NvshLv26DqMb']);
  assert.deepEqual(one.artists, ['Tyler, The Creator']);
  assert.ok(many.artists.length > 1 && many.artists.every((a) => !a.includes(',')), many.artists.join(' + '));
});

await test('an artist whose name is inside another’s isn’t the same artist', () => {
  // "-M-" is just "m" without its dashes: his song was a wrong answer for every artist with an m.
  for (const [a, b] of [['-M-', 'Lamp'], ['-M-', 'Minnie'], ['-M-', 'm.o.v.e'], ['-M-', 'M. Pokora'], ['IU', 'Belgium'], ['Air', 'Fairground'], ['Seal', 'Sealife'], ['嵐', '五十嵐はるみ']]) {
    assert.equal(sameArtist(a, b) || sameArtist(b, a), false, `${a} / ${b}`);
  }
  for (const [a, b] of [['-M-', 'M'], ['Daft Punk', 'Daft Punk feat. Pharrell'], ['The Weeknd', 'Weeknd'], ['i-dle', '(G)I-DLE'], ['Beyoncé', 'BEYONCE'], ['IU', 'IU & SUGA'], ['宇多田ヒカル', '宇多田ヒカルfeat.椎名林檎'], ['Kenshi Yonezu', 'Kenshi Yonezu 米津玄師']]) {
    assert.equal(sameArtist(a, b) && sameArtist(b, a), true, `${a} / ${b}`);
  }
  const monster = T('Un monstre à Paris', '-M-');
  for (const artist of ['Lamp', 'Minnie', 'Metal Mario']) {
    const answer = T('The answer', artist);
    const theirs = lib('theirs', 6).map((t) => ({ ...t, artists: [artist] }));
    for (let run = 0; run < 20; run++) {
      const wrong = wrongOnes(makeChoices(answer, [answer, monster, ...lib('other', 20)], theirs));
      assert.ok(wrong.every((c) => c.artist === artist), `${artist}: ${wrong.map((c) => c.artist)}`);
    }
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

await test('an artist with one song: the songs near it on Deezer (same series), not songs from anywhere', () => {
  const answer = T('Excellent Condition', 'イクノディクタス (CV. 田澤茉純)');
  const near = [
    T('ユメヲカケル！', 'Nice Nature (CV: Kaori Maeda)'), T('うまぴょい伝説 (Game Size)', 'Maruzensky (CV: Lynn)'), T('うまぴょい伝説', 'Narita Brian (CV: Rika Kinugawa)'),
    T('TAILWIND', 'Matikanetannhauser (CV: Hikaru Tono)'), T('Hat on your Head！ (PV Size)', 'Rice Shower (CV: Manaka Iwami)'),
  ].map((t) => ({ ...t, near: true }));
  for (let i = 0; i < 20; i++) {
    const wrong = wrongOnes(makeChoices(answer, [answer, ...lib('other', 20)], near));
    assert.equal(wrong.length, 3);
    assert.ok(wrong.every((c) => near.some((x) => x.artists[0] === c.artist)), `all from the same series: ${wrong.map((c) => c.artist)}`);
    assert.ok(wrong.filter((c) => /うまぴょい/.test(c.title)).length <= 1, 'one version of a song at most');
    assert.ok(!wrong.some((c) => /Size/.test(c.title)), 'no "(Game Size)" giving versions away');
  }
  // The artist's own songs still come first.
  const own = [T('Own 1', 'X'), T('Own 2', 'X'), T('Own 3', 'X')];
  const wrong = wrongOnes(makeChoices(answer, [answer], [...near, ...own]));
  assert.deepEqual(wrong.map((c) => c.artist), Array(3).fill(answer.artists[0]));
  assert.equal(cleanTitle('うまぴょい伝説 (TV Size)'), 'うまぴょい伝説');
  assert.equal(cleanTitle('Song (Short Ver.)'), 'Song');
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
  assert.match(await romanizeTitle('らびゅー'), /^Raby.+ \(らびゅー\)$/, 'not in the dictionary: read by its letters');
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
  const shown = [];
  for (let i = 0; i < room.game.rounds.length; i++) {
    room.game.index = i;
    shown.push(...room.view('a').game.choices.map((c) => c.title));
  }
  room.game.index = 0;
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
  const shown = [];
  room.state = 'final';
  for (const x of room.view('a').final.tracks) shown.push(...x.artists);
  room.state = 'playing';
  for (let i = 0; i < room.game.rounds.length; i++) {
    room.game.index = i;
    shown.push(...room.view('a').game.choices.map((c) => c.artist));
  }
  assert.ok(!shown.some(isJapanese), shown.join(' / '));
  assert.ok(shown.includes('Kenshi Yonezu') && shown.includes('Aimyon'));
  assert.ok(room.game.rounds.some((r) => r.track.artists.includes('米津玄師')), 'the songs keep their original names (searches, saves)');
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
  assert.deepEqual(await parseDeezerLink('https://www.deezer.com/fr/artist/27'), { kind: 'artist', id: '27' });
  assert.equal(await parseDeezerLink('https://example.com/playlist/1'), null);
});

await test('search box: artists, albums, playlists and songs by name; an artist as a list of their songs', async () => {
  const found = await deezerSearch('  daft   punk ');
  assert.deepEqual([...new Set(found.map((x) => x.kind))].sort(), ['album', 'artist', 'playlist', 'track']);
  assert.equal(found[0].kind, 'artist', 'the start of an artist’s name: the artist first');
  assert.equal(found[0].name, 'Daft Punk');
  assert.ok(found.every((x) => /^[0-9]+$/.test(x.id) && x.name));
  assert.equal(await deezerSearch('Daft Punk'), found, 'the same search again: no new requests');
  assert.equal((await deezerSearch('get lucky daft punk'))[0].kind, 'track', 'a song’s name: songs first');
  assert.deepEqual(await deezerSearch('a'), [], 'too short to search');
  const artist = await deezerCollection('artist', found[0].id);
  assert.equal(artist.name, 'Daft Punk');
  assert.ok(artist.total > 20);
  const songs = await deezerCollectionTracks('artist', artist.id, { max: 200 });
  assert.ok(songs.length > 20 && songs.every((t) => t.title && t.artists[0]));
  assert.ok((await deezerListPage('artist', artist.id)).songs.length > 20, 'its songs can be looked through');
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
    let cut = null;
    const heard = new Set();
    for (let run = 0; run < 6; run++) {
      asked.length = 0;
      const out = await deezerCollectionTracks('playlist', '1', { max: 200 });
      assert.equal(out.length, 200, 'four separate blocks');
      assert.ok(!out.some((t) => heard.has(t.deezerId)), 'never the songs an earlier game read');
      for (const t of out) heard.add(t.deezerId);
      assert.ok(asked.length === 5 || asked.length === 6, 'one request for the size, then 4 blocks (one more when a block wraps past the end)');
      const blocks = asked.slice(1).sort((a, b) => a - b);
      const wraps = asked.length === 6;
      // One block from each quarter of the list, counted from where the deck was cut.
      // (A block that wraps past the end reads its last songs from the top of the list: place 0.)
      cut ??= blocks.at(-1) % 50;
      assert.ok(blocks.every((o) => o % 50 === cut || (wraps && o === 0)), 'blocks of one deck');
      if (!wraps && out.some((t) => t.deezerId <= 50) && blocks[0] > 50) fromTop++;
    }
    assert.equal(fromTop, 0, 'the first page read for the size is not kept');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test('a Deezer song that can’t be played any more is kept, to be found again by name', async () => {
  const base = { id: 3059676091, title: 'Ma Meilleure Ennemie', artist: { name: 'Stromae' }, album: { title: 'Arcane', cover_xl: 'https://c/x.jpg' }, duration: 200 };
  const ok = normalizeDeezerTrack({ ...base, readable: true, preview: 'https://p/1.mp3' });
  assert.equal(ok.deezerId, 3059676091);
  assert.equal(ok.preview, 'https://p/1.mp3');
  const dead = normalizeDeezerTrack({ ...base, readable: false, preview: '' });
  assert.ok(dead, 'not dropped');
  assert.equal(dead.key, ok.key, 'the same song');
  assert.equal(dead.title, 'Ma Meilleure Ennemie');
  assert.equal(dead.deezerId, null, 'its dead id isn’t used to play it');
  assert.equal(dead.preview, null);
});

await test('songs listed without a clip get one from their Deezer id', async () => {
  const fav = (await deezerCollectionTracks('playlist', '181356951', { max: 20 })).find((t) => t.deezerId); // a Loved tracks playlist (a song still playable on Deezer)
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

await test('the host picks 2, 4 or 6 answers per round', async () => {
  const pool = Array.from({ length: 20 }, (_, i) => T(`Song ${i}`, `Artist ${i}`, { preview: `/media/c${i}.wav`, local: true }));
  for (const n of [2, 4, 6]) {
    const c = makeChoices(pool[0], pool, [], n);
    assert.equal(c.length, n);
    assert.equal(c.filter((x) => x.correct).length, 1);
    assert.deepEqual(c.map((x) => x.id), [...'abcdef'.slice(0, n)]);
    assert.equal(new Set(c.map((x) => x.title)).size, n, 'no title twice');
  }
  assert.equal(makeChoices(pool[0], pool).length, 4, '4 by default');

  const libs = { p1: pool.slice(0, 10), p2: pool.slice(10) };
  const room = new Room('CHO6', { emit: () => {}, spotifyFor: (pid) => ({ liked: async () => libs[pid], playlistTracks: async () => [] }) });
  room.join({ id: 'p1', name: 'Ana', spotify: true }, 'p1');
  room.join({ id: 'p2', name: 'Ben', spotify: true }, 'p2');
  room.setSources('p1', { liked: true, likedTotal: 10, playlists: [] });
  room.setSources('p2', { liked: true, likedTotal: 10, playlists: [] });
  assert.equal(room.settings.choices, 4);
  room.setSettings('p1', { choices: 5 }); // not an option
  assert.equal(room.settings.choices, 4);
  room.setSettings('p2', { choices: 2 }); // non-host: ignored
  assert.equal(room.settings.choices, 4);
  room.setSettings('p1', { choices: 6, rounds: 4 });
  assert.equal(room.view('p2').settings.choices, 6, 'everyone sees the host’s pick');
  await room.start('p1');
  assert.equal(room.state, 'playing', room.notice || '');
  for (const r of room.game.rounds) assert.equal(r.choices.length, 6);
  room.destroy();
});

await test('option: answers show only the artists they share, no featured artists', async () => {
  const c = (artists) => ({ artist: artists.join(', '), artists });
  assert.deepEqual(sharedArtists([c(['Vianney', 'Zazie']), c(['Vianney']), c(['Vianney']), c(['Vianney', 'Kendji'])]), [['Vianney'], ['Vianney'], ['Vianney'], ['Vianney']], 'the feat on one answer is gone');
  assert.deepEqual(sharedArtists([c(['A', 'B']), c(['B', 'A']), c(['A', 'B', 'C'])]), [['A', 'B'], ['A', 'B'], ['A', 'B']], 'all shared ones kept, same line on each');
  assert.deepEqual(sharedArtists([c(['Stromae', 'Pomme']), c(['Angèle']), c(['Orelsan', 'Stromae'])]), [['Stromae'], ['Angèle'], ['Orelsan']], 'nothing shared: each one’s main artist');
  assert.deepEqual(sharedArtists([{ artist: 'X, Y' }, { artist: 'X' }]), [['X'], ['X']], 'older rounds without the list');
  assert.equal(withoutFeat('Ma Meilleure Ennemie ft. Coldplay'), 'Ma Meilleure Ennemie');
  assert.equal(withoutFeat('Bad Habits feat Ed Sheeran'), 'Bad Habits');
  assert.equal(withoutFeat('Feather'), 'Feather');
  assert.equal(withoutFeat('Gift of a Friend'), 'Gift of a Friend');
  // A "ft." version is the same song: never a wrong answer next to it.
  const mme = T('Ma Meilleure Ennemie (from the series Arcane League of Legends)', 'Stromae');
  const others = [T('Ma Meilleure Ennemie ft. Coldplay', 'Stromae'), T('carmen', 'Stromae'), T('Déclaration', 'Stromae'), T('Papaoutai', 'Stromae'), T('Santé', 'Stromae')];
  for (let i = 0; i < 20; i++) assert.ok(!makeChoices(mme, [mme, ...others]).some((x) => !x.correct && /Meilleure/.test(x.title)), 'no other version of the answer');

  const pool = [T('Song A', 'Band'), T('Song B', 'Band'), T('Song C', 'Band'), T('Song D', 'Band'), T('Song E', 'Band')].map((t, i) => ({ ...t, preview: `/media/d${i}.wav`, local: true }));
  pool[0].artists = ['Band', 'Guest Star'];
  pool[1].title = 'Song B ft. Someone';
  const room = new Room('COMA', { emit: () => {}, spotifyFor: () => ({ liked: async () => pool, playlistTracks: async () => [] }), deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.join({ id: 'g', name: 'G', spotify: true }, 'g');
  room.setSources('h', { liked: true, likedTotal: 5, playlists: [] });
  assert.equal(room.settings.commonArtists, true, 'on by default');
  room.setSettings('g', { commonArtists: false });
  assert.equal(room.settings.commonArtists, true, 'only the host changes it');
  room.setSettings('h', { rounds: 5 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  for (let i = 0; i < room.game.rounds.length; i++) {
    room.game.index = i;
    for (const ch of room.view('g').game.choices) {
      assert.equal(ch.artist, 'Band', 'no Guest Star');
      assert.ok(!/ft\./.test(ch.title), ch.title);
    }
  }
  assert.ok(room.game.rounds.some((r) => r.choices.some((ch) => ch.artist === 'Band, Guest Star')), 'the song itself keeps its artists');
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
    track: async (id) => (id === '1' ? { error: 'not found' } : { ...T('One More Time', 'Daft Punk'), deezerId: Number(id), preview: 'https://clip' }),
    tracks: async (kind, id) =>
      ({
        900: [T('Rolling in the Deep', 'Adele'), T('Yellow', 'Coldplay'), T('Halo', 'Beyoncé')],
        901: [T('Toxic', 'Britney Spears'), T('Umbrella', 'Rihanna')],
      })[id] || [],
  };
  const room = new Room('DZR1', { emit: () => {}, spotifyFor: () => null, deezer: fakeDeezer });
  room.join({ id: 'dee', name: 'Dee', spotify: false }, 'dee');
  assert.equal((await room.addDeezer('dee', 'https://www.deezer.com/track/1')).ok, false, 'a song that isn’t there');
  room.setExcluded('dee', trackKey('One More Time', 'Daft Punk'), true);
  for (let i = 0; i < 2; i++) assert.equal((await room.addDeezer('dee', 'https://www.deezer.com/track/3135553')).ok, true, 'a single song');
  assert.equal(room.view('dee').players[0].deezer.songCount, 1, 'kept once');
  assert.equal(room.isExcluded('dee', trackKey('One More Time', 'Daft Punk')), false, 'added on purpose: no longer left out');
  assert.equal(room.players.get('dee').deezer.songs[0].preview, null, 'its clip’s address isn’t kept (it expires)');
  assert.equal(room.view('dee').players[0].estimate, 1);
  const saved = JSON.parse(JSON.stringify(room.deezerOf('dee')));
  room.join({ id: 'eve', name: 'Eve', spotify: false }, 'eve');
  await room.restoreDeezer('eve', saved);
  const eve = room.view('dee').players.find((p) => p.id === 'eve').deezer;
  assert.equal(eve.songCount, 1, 'back next time');
  assert.equal(eve.songs, undefined, 'the others don’t get the names');
  const read = await room.readMusic(room.players.get('eve'));
  assert.deepEqual(read.tracks.map((t) => [t.title, t.deezerId, t.id]), [['One More Time', 3135553, undefined]]);
  room.remove('eve');
  room.toggleDeezer('dee', '3135553', 'track');
  assert.equal(room.deezerOf('dee'), null, 'taken away again');
  const res = await room.addDeezer('dee', 'https://www.deezer.com/fr/profile/42');
  assert.equal(res.ok, true);
  assert.deepEqual(room.players.get('dee').deezer.picks.map((x) => x.id), ['900'], 'Loved tracks picked by default');
  room.toggleDeezer('dee', '901');
  room.toggleDeezer('dee', 'nope'); // not on the profile: ignored
  assert.deepEqual(room.players.get('dee').deezer.picks.map((x) => x.id), ['900', '901']);
  await room.addDeezer('dee', 'https://www.deezer.com/artist/900'); // the same number as a playlist
  assert.equal(room.players.get('dee').deezer.picks.length, 3);
  room.toggleDeezer('dee', '900', 'artist');
  assert.deepEqual(room.players.get('dee').deezer.picks.map((x) => x.kind), ['playlist', 'playlist'], 'only the artist went away');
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

await test('Spotify playlist links: read with anyone’s login, never someone else’s private one, remembered', async () => {
  const id = (c) => c.repeat(22);
  const link = (c) => `https://open.spotify.com/intl-fr/playlist/${id(c)}?si=abc`;
  const asked = [];
  const refuse = (status) => { throw Object.assign(new Error(String(status)), { status }); };
  // The host's login can't see playlist B; the friend's can. C is private. D is made by Spotify.
  const client = (pid) => ({
    playlistInfo: async (x) => {
      asked.push(`${pid}:${x[0]}`);
      if (x === id('D') || (x === id('B') && pid === 'host')) refuse(404);
      return { id: x, name: `List ${x[0]}`, image: null, total: 12, private: x === id('C') };
    },
    playlistTracks: async (x) => { if (x === id('B') && pid === 'host') refuse(403); return lib(x[0], 12).map((t, i) => ({ ...t, deezerId: 800 + i, preview: 'https://clip' })); },
    listPage: async () => ({ songs: [T('X', 'Y')], next: null, total: 1 }),
    likedAmong: async () => new Set(),
  });
  const room = new Room('LINK', { emit: () => {}, spotifyFor: (pid) => (['host', 'pal'].includes(pid) ? client(pid) : null), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'g');
  assert.match((await room.addSpotifyList('g', link('A'))).error, /logged in to Spotify/, 'nobody to read it with');
  room.join({ id: 'host', name: 'Host', spotify: true }, 'host');
  room.join({ id: 'pal', name: 'Pal', spotify: true }, 'pal');
  assert.equal((await room.addSpotifyList('g', 'https://open.spotify.com/album/x')).ok, false);
  assert.deepEqual(await room.addSpotifyList('g', link('A')), { ok: true, added: 'List A' });
  asked.length = 0;
  assert.equal((await room.addSpotifyList('g', link('B'))).ok, true);
  assert.deepEqual(asked, ['host:B', 'pal:B'], 'refused with one login: the next one');
  assert.match((await room.addSpotifyList('g', link('C'))).error, /private/);
  assert.equal((await room.addSpotifyList('host', link('C'))).ok, true, 'their own login may see it');
  assert.match((await room.addSpotifyList('g', link('D'))).error, /made by Spotify/);
  // Several at once, as a one-line box leaves them: glued together, one twice, one that can't be read.
  room.removeSpotifyList('g', id('A'));
  room.removeSpotifyList('g', id('B'));
  const many = await room.addSpotifyLists('g', `${link('A')}?si=123${link('D')}${link('B')}?si=4 spotify:playlist:${id('A')}`);
  assert.deepEqual([many.ok, many.added, many.failed.length], [true, ['List A', 'List B'], 1]);
  assert.match(many.failed[0], /made by Spotify/);
  assert.equal((await room.addSpotifyLists('g', 'no link here')).ok, false);
  const me = room.view('g').players.find((p) => p.id === 'g');
  assert.deepEqual(me.spotLists.map((x) => x.name), ['List A', 'List B']);
  assert.equal(me.estimate, 24);
  assert.equal(room.spotListPage('g', id('C'), 0), null, 'not one of theirs');
  assert.equal((await room.spotListPage('g', id('A'), 0)).songs.length, 1);
  const read = await room.readMusic(room.players.get('g'));
  assert.deepEqual([read.tracks.length, read.problems], [24, []]);
  const saved = JSON.parse(JSON.stringify(room.spotListsOf('g')));
  room.join({ id: 'n', name: 'New', spotify: false }, 'n');
  room.restoreSpotLists('n', [...saved, { id: '../me' }, null]);
  assert.equal(room.spotListsOf('n').length, 2, 'back next time, nonsense dropped');
  room.removeSpotifyList('n', id('A'));
  room.removeSpotifyList('n', id('B'));
  assert.equal(room.spotListsOf('n'), null);
  room.remove('host');
  room.remove('pal');
  const alone = await room.readMusic(room.players.get('g'));
  assert.equal(alone.problems.length, 2, 'nobody logged in any more: said, not a crash');
  assert.match(alone.problems[0], /logged in to Spotify/);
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

await test('“Best of the game”: fastest, streak, buzzer, sharpest, easiest, hardest, trickiest library', () => {
  const names = { a: 'Ann', b: 'Bob', c: 'Cy' };
  const R = (title, owner, results) => ({ track: T(title, `${title} artist`, { image: `https://img/${title}` }), owners: [owner], results });
  const ok = (id, ms, extra = {}) => ({ id, correct: true, ms, points: 900, ...extra });
  const no = (id, ms) => ({ id, correct: false, ms, points: 0 });
  const rounds = [
    R('One', 'a', [ok('b', 1200), ok('c', 2500), ok('a', 900)]),
    R('Two', 'a', [ok('b', 800), no('c', 3000), ok('a', 4000)]),
    R('Three', 'b', [no('a', 5000), no('c', 6000), no('b', 2000)]),
    R('Four', 'b', [ok('b', 700), no('a', 6700), ok('c', 6700)]),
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
  assert.equal(get('easiest').detail, '“One” by One artist: 3 right, 1.5 s on average');
  assert.match(get('hardest').detail, /“Three”.*nobody got it/);
  assert.equal(get('library').who[0].name, 'Bob', 'Bob’s songs: the others got 1 of 4');
  assert.deepEqual(bestOf([{ track: T('x', 'y'), owners: ['a'] }], (id) => id), [], 'no round played: nothing');
  const once = bestOf([R('Solo', 'a', [ok('b', 1500), no('a', 2000)])], (id) => names[id]);
  assert.ok(!once.some((h) => h.key === 'sharpest'), 'one right answer is not enough for “Sharpest ear”');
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

await test('points: 1000 for instant, 350 at the buzzer, no bonus at 6.7 s', () => {
  const room = new Room('PTS1', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  for (const id of ['a', 'b', 'c']) room.join({ id, name: id.toUpperCase(), spotify: false }, id);
  const choices = [{ id: 'r', correct: true }, { id: 'w', correct: false }];
  room.state = 'playing';
  const startedAt = Date.now() - 4000;
  room.game = { rounds: [{ choices, track: T('Song', 'Artist'), owners: ['a'] }], index: 0, phase: 'question', answers: new Map(), startedAt, deadline: startedAt + 15000 };
  room.answer('b', 'r'); // about 4 s
  room.game.startedAt = Date.now() - 6700;
  room.answer('a', 'r'); // 6.7 s
  room.answer('c', 'w');
  const plain = (x) => Math.round(1000 - 650 * (x.ms / 15000));
  const [a, b, c] = ['a', 'b', 'c'].map((id) => room.game.answers.get(id));
  assert.equal(a.points, plain(a), `6.7 s scores normally: ${a.ms} ms → ${a.points}`);
  assert.equal(b.points, plain(b));
  assert.ok(b.points > a.points, 'the faster right answer scores more');
  assert.equal(c.points, 0, 'a wrong answer scores nothing');
  assert.equal('sixSeven' in a, false);
  // The ends: instant and at the buzzer (or later: never under 350).
  for (const [ms, want] of [[0, 1000], [15000, 350], [16000, 350], [7500, 675]]) {
    room.game = { rounds: [{ choices, track: T('Song', 'Artist'), owners: ['a'] }], index: 0, phase: 'question', answers: new Map(), startedAt: Date.now() - ms, deadline: 0 };
    room.answer('a', 'r');
    assert.ok(Math.abs(room.game.answers.get('a').points - want) <= 1, `${ms} ms → ${room.game.answers.get('a').points}, want ${want}`);
  }
  room.destroy();
});

// A tiny valid WAV (silence) and JPEG header, like the browser uploads.
function wavBytes(samples = 800, fill = 0) {
  const b = Buffer.alloc(44 + samples * 2, fill);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(32000, 24); b.writeUInt32LE(64000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(samples * 2, 40);
  return b;
}
const jpgBytes = (n = 200) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)]);

await test('songs from files: clips and covers are checked, stored once, named by content', () => {
  const dir = path.join(os.tmpdir(), `earworm-test-${process.pid}-store`);
  const store = createLocalStore(dir);
  const id = store.save(wavBytes(), 'wav');
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(store.save(wavBytes(), 'wav'), id, 'same clip, same id');
  assert.notEqual(store.save(wavBytes(801), 'wav'), id);
  assert.ok(store.has(id, 'wav'));
  assert.equal(store.has(id, 'jpg'), false);
  assert.equal(store.has('../../etc', 'wav'), false);
  assert.equal(store.pathOf('../x', 'wav'), null);
  assert.throws(() => store.save(Buffer.from('not a wav at all, just text padding padding padding'), 'wav'), /WAV/);
  assert.throws(() => store.save(wavBytes(), 'jpg'), /JPEG/);
  assert.throws(() => store.save(wavBytes(), 'exe'));
  const cover = store.save(jpgBytes(), 'jpg');
  assert.equal(kindOf('audio/wav'), 'wav');
  assert.equal(kindOf('image/jpeg; charset=x'), 'jpg');
  assert.equal(kindOf('text/html'), null);
  // What a browser sends → what's kept.
  assert.deepEqual(cleanLocalSong({ clip: id, cover, title: '  Midnight\n City ', artist: 'M83', album: 'Hurry Up' }, store),
    { clip: id, cover, title: 'Midnight City', artist: 'M83', album: 'Hurry Up', folder: null });
  assert.equal(cleanLocalSong({ clip: id, title: 'X', folder: ' Anime\n OSTs ' }, store).folder, 'Anime OSTs', 'the folder it came from is kept');
  assert.equal(cleanLocalSong({ clip: id, cover: 'f'.repeat(32), title: 'X', artist: '' }, store).cover, null, 'cover not uploaded: none');
  assert.equal(cleanLocalSong({ clip: id, title: 'X' }, store).artist, 'Unknown artist');
  assert.equal(cleanLocalSong({ clip: 'a'.repeat(32), title: 'X' }, store), null, 'clip never uploaded');
  assert.equal(cleanLocalSong({ clip: id, title: '  ' }, store), null, 'no title');
  const t = localTrack({ clip: id, cover, title: 'Midnight City', artist: 'M83', album: null });
  assert.equal(t.preview, `/media/${id}.wav`);
  assert.equal(t.image, `/media/${cover}.jpg`);
  assert.equal(t.key, trackKey('Midnight City', 'M83'));
  assert.equal(t.local, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

await test('songs from files: title and artist from the file name', () => {
  assert.deepEqual(fromFileName('M83 - Midnight City (Official Video).mp4'), { artist: 'M83', title: 'Midnight City' });
  assert.deepEqual(fromFileName('03. Daft Punk – One More Time [HD].m4a'), { artist: 'Daft Punk', title: 'One More Time' });
  assert.deepEqual(fromFileName('Bohemian_Rhapsody.mp3'), { artist: '', title: 'Bohemian Rhapsody' });
  assert.deepEqual(fromFileName('Aya Nakamura - Djadja (Clip officiel).mp4'), { artist: 'Aya Nakamura', title: 'Djadja' });
  assert.deepEqual(fromFileName('Artist - Song | Live at Wembley.mp4'), { artist: 'Artist', title: 'Song' });
});

await test('songs from files: tags from MP4 / M4A and MP3 (ID3 2.2, 2.3, 2.4), cover included', async () => {
  const box = (type, ...parts) => { const body = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
  const data = (kind, payload) => box('data', Buffer.from([0, 0, 0, kind, 0, 0, 0, 0]), payload);
  const jpeg = jpgBytes(50);
  const ilst = box('ilst', box('©nam', data(1, Buffer.from('Ça Plane Pour Moi'))), box('aART', data(1, Buffer.from('Plastic Bertrand'))), box('©alb', data(1, Buffer.from('AN1'))), box('covr', data(13, jpeg)));
  const moov = box('moov', box('mvhd', Buffer.alloc(100)), box('udta', box('XTRA', Buffer.alloc(4))), box('udta', box('meta', Buffer.alloc(4), box('hdlr', Buffer.alloc(25)), ilst)));
  // moov after the media, as some apps write it
  const mp4 = Buffer.concat([box('ftyp', Buffer.from('M4A \x00\x00\x00\x00')), box('mdat', Buffer.alloc(5000)), moov]);
  const t = await readTags(new File([mp4], 'x.m4a'));
  assert.equal(t.title, 'Ça Plane Pour Moi');
  assert.equal(t.artist, 'Plastic Bertrand', 'album artist when there’s no artist');
  assert.equal(t.album, 'AN1');
  assert.equal(t.cover.type, 'image/jpeg');
  assert.deepEqual(Buffer.from(await t.cover.arrayBuffer()), jpeg);

  const syncsafe = (n) => Buffer.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  const id3 = (ver, frames) => {
    const body = Buffer.concat(frames.map(([id, payload]) => {
      if (ver === 2) { const h = Buffer.alloc(6); h.write(id, 0, 'latin1'); h.writeUIntBE(payload.length, 3, 3); return Buffer.concat([h, payload]); }
      const h = Buffer.alloc(10); h.write(id, 0, 'latin1');
      if (ver === 4) syncsafe(payload.length).copy(h, 4); else h.writeUInt32BE(payload.length, 4);
      return Buffer.concat([h, payload]);
    }));
    return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, ver, 0, 0]), syncsafe(body.length), body, Buffer.alloc(400)]);
  };
  const utf16 = (str) => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(str + '\x00', 'utf16le')]);
  const utf8 = (str) => Buffer.concat([Buffer.from([3]), Buffer.from(str)]);
  const latin1 = (str) => Buffer.concat([Buffer.from([0]), Buffer.from(str, 'latin1')]);
  const v3 = await readTags(new File([id3(3, [['TIT2', utf16('Déjà Vu')], ['TPE1', utf16('Beyoncé')], ['APIC', Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\x00'), Buffer.from([3]), Buffer.from('cover\x00'), jpeg])]]) ], 'x.mp3'));
  assert.deepEqual([v3.title, v3.artist], ['Déjà Vu', 'Beyoncé']);
  assert.deepEqual(Buffer.from(await v3.cover.arrayBuffer()), jpeg);
  const v4 = await readTags(new File([id3(4, [['TIT2', utf8('夜に駆ける')], ['TPE1', utf8('YOASOBI')], ['TALB', latin1('Single')], ['APIC', Buffer.concat([Buffer.from([1]), Buffer.from('image/png\x00'), Buffer.from([3]), Buffer.from([0xff, 0xfe, 0x41, 0, 0, 0]), jpeg])]])], 'x.mp3'));
  assert.deepEqual([v4.title, v4.artist, v4.album], ['夜に駆ける', 'YOASOBI', 'Single']);
  assert.equal(v4.cover.type, 'image/png');
  assert.deepEqual(Buffer.from(await v4.cover.arrayBuffer()), jpeg, 'utf-16 picture description skipped');
  const v2 = await readTags(new File([id3(2, [['TT2', latin1('Old Song')], ['TP1', latin1('Old Band')]])], 'x.mp3'));
  assert.deepEqual([v2.title, v2.artist], ['Old Song', 'Old Band']);
  assert.deepEqual(await readTags(new File([wavBytes()], 'x.wav')), {}, 'no tags: the file name is used');
});

await test('a player’s songs from files: added once, in the game with their own clip, even for full-song players', async () => {
  const lookups = [];
  const room = new Room('LOC1', {
    emit: () => {},
    spotifyFor: () => ({ liked: async () => lib('sp', 40).map((t) => ({ ...t, spotifyId: t.key.slice(0, 22) })), searchTrack: async (t) => { lookups.push(t.title); return { spotifyId: 'x'.repeat(22) }; } }),
    deezer: { ...DEEZER_NONE },
  });
  room.join({ id: 'h', name: 'Host', spotify: true }, 'h');
  room.join({ id: 'g', name: 'Guest', spotify: true }, 'g');
  room.setAudio('h', 'spotify');
  room.setAudio('g', 'spotify'); // full songs for everyone
  room.setSources('h', { liked: true, likedTotal: 40, playlists: [] });
  const songs = Array.from({ length: 6 }, (_, i) => ({ clip: String(i).repeat(32), cover: null, title: `Home Song ${i}`, artist: `Band ${i}`, album: null }));
  assert.deepEqual(room.addLocal('g', songs), { ok: true, added: 6, total: 6 });
  assert.deepEqual(room.addLocal('g', songs.slice(0, 2)), { ok: true, added: 0, total: 6 }, 'the same songs again: kept once');
  const mine = room.view('g').players.find((p) => p.id === 'g').local;
  assert.equal(mine.count, 6);
  assert.equal(mine.songs.length, 6, 'the player sees their list');
  assert.equal(room.view('h').players.find((p) => p.id === 'g').local.songs, undefined, 'the others see a count');
  assert.equal(room.localOf('g').length, 6);
  room.removeLocal('g', mine.songs[0].key);
  assert.equal(room.localOf('g').length, 5);
  // On the left, by the folder they came from (songs picked one by one: one "files" entry).
  room.addLocal('g', [
    { clip: '7'.repeat(32), cover: 'c'.repeat(32), title: 'Anime 1', artist: 'A', folder: 'Anime' },
    { clip: '8'.repeat(32), cover: null, title: 'Anime 2', artist: 'A', folder: 'Anime' },
    { clip: '9'.repeat(32), cover: null, title: 'Rap 1', artist: 'R', folder: 'Rap' },
    { clip: 'a'.repeat(32), cover: null, title: 'Picked 1', artist: 'P', album: 'Some Album' }, // picked one by one: its album
    { clip: 'b'.repeat(32), cover: null, title: 'Picked 2', artist: 'P', album: 'Anime', folder: 'Rap' }, // the album wins over the folder
  ]);
  assert.deepEqual(room.view('h').players.find((p) => p.id === 'g').local.folders.map((x) => [x.name, x.count, !!x.image]),
    [[null, 5, false], ['Anime', 3, true], ['Rap', 1, false], ['Some Album', 1, false]], 'by album; no album: by folder; others see them too');
  assert.deepEqual(room.localOf('g').filter((x) => x.folder).map((x) => x.folder), ['Anime', 'Anime', 'Rap', 'Rap'], 'remembered with their folder');
  for (const x of room.localOf('g').filter((t) => t.folder || t.album)) room.removeLocal('g', room.view('g').players.find((p) => p.id === 'g').local.songs.find((t) => t.title === x.title).key);
  assert.equal(room.localOf('g').length, 5);
  room.setSettings('h', { rounds: 6 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  const local = room.game.rounds.filter((r) => r.track.local);
  assert.equal(local.length, 3, 'half the rounds: the guest’s share');
  for (const r of local) {
    assert.match(r.track.preview, /^\/media\/[0-9]{32}\.wav$/);
    assert.equal(r.track.spotifyId, undefined, 'never swapped for a Spotify version');
  }
  assert.ok(!lookups.some((t) => t.startsWith('Home Song')), 'songs from files aren’t looked up');
  while (!room.game.rounds[room.game.index].track.local) await room.nextRound();
  const v = room.view('h').game;
  assert.match(v.audio, /^\/media\//);
  assert.equal(v.spotifyUri, null, 'full-song players play the clip for this round');
  assert.equal(v.deezerId, null);
  room.destroy();
});

await test('No repeats: everyone keeps their rounds; a player out of new songs gets their whole list again, reshuffled', async () => {
  const big = Array.from({ length: 300 }, (_, i) => T(`Big song ${i}`, `Big artist ${i}`, { spotifyId: `big${i}`.padEnd(22, 'x') }));
  const room = new Room('NORE', { emit: () => {}, spotifyFor: () => ({ playlistTracks: async () => big, searchTrack: async () => null }), deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'Host', spotify: true }, 'h');
  room.join({ id: 'g', name: 'Filer', spotify: true }, 'g');
  room.setAudio('h', 'spotify');
  room.setAudio('g', 'spotify');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 300 }] });
  room.addLocal('g', Array.from({ length: 12 }, (_, i) => ({ clip: String(i % 10).repeat(32), cover: null, title: `File song ${i}`, artist: `File band ${i}` })));
  room.setSettings('h', { rounds: 10 });
  const games = [];
  for (let game = 0; game < 5; game++) {
    await room.start('h');
    assert.equal(room.state, 'playing', room.notice || '');
    assert.equal(room.game.rounds.length, 10);
    const files = room.game.rounds.filter((r) => r.track.local).map((r) => r.track.title);
    assert.equal(files.length, 5, 'their 5 rounds, every game');
    assert.equal(new Set(files).size, 5, 'never twice in one game');
    games.push(files);
    room.state = 'lobby';
  }
  assert.ok(new Set([...games[0], ...games[1]]).size === 10, 'games 1-2: 10 different songs');
  const count = new Map();
  for (const x of games.flat()) count.set(x, (count.get(x) || 0) + 1);
  assert.equal(count.size, 12, 'all 12 came up');
  const n = [...count.values()];
  assert.ok(Math.max(...n) - Math.min(...n) <= 1, `each comes back once before any comes back twice: ${n}`);
  room.destroy();
});

await test('No repeats with only songs from files: once all were played, they come back in turn (least played first)', async () => {
  const room = new Room('CYCL', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'H', spotify: false }, 'h');
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  const files = (who, n) => Array.from({ length: n }, (_, i) => ({ clip: String(i % 10).repeat(32), cover: null, title: `${who} song ${i}`, artist: `${who} band ${i}` }));
  room.addLocal('h', files('H', 7));
  room.addLocal('g', files('G', 6));
  room.setSettings('h', { rounds: 10 });
  const count = new Map();
  for (let game = 0; game < 6; game++) {
    await room.start('h');
    assert.equal(room.state, 'playing', room.notice || '');
    const titles = room.game.rounds.map((r) => r.track.title);
    assert.equal(titles.length, 10);
    assert.equal(new Set(titles).size, 10, 'never twice in one game');
    for (const x of titles) count.set(x, (count.get(x) || 0) + 1);
    room.state = 'lobby';
  }
  for (const who of ['H', 'G']) {
    const n = [...count].filter(([k]) => k.startsWith(who)).map(([, v]) => v);
    assert.ok(Math.max(...n) - Math.min(...n) <= 1, `${who}'s songs come back evenly: ${n}`);
  }
  room.destroy();
});

await test('speed round: an option (off, 1, 3 or 5 s); everyone hears the same clip, twice', async () => {
  const clip = (owner, n) => lib(owner, n).map((x, i) => ({ ...x, spotifyId: `${owner}${i}`.padEnd(22, 'z'), deezerId: 100 + i, preview: `https://clip/${owner}${i}`, durationMs: 200_000 }));
  const songs = clip('sp', 20);
  const client = () => ({ playlistTracks: async () => songs, searchTrack: async () => null, likedAmong: async () => new Set() });
  const room = new Room('SPED', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  assert.equal(room.settings.speed, 0, 'off by default: the normal game');
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.setAudio('h', 'spotify');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 20 }] });
  for (const bad of [2, '3', 10, -1, null, true]) { room.setSettings('h', { speed: bad }); assert.equal(room.settings.speed, 0, `refuses ${bad}`); }
  room.setSettings('h', { rounds: 5 });
  // Off: Spotify Premium plays the full song.
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  let v = room.view('h').game;
  assert.ok(v.spotifyUri, 'full songs when the speed round is off');
  assert.equal(v.speed, null);
  room.state = 'lobby';
  for (const s of [1, 3, 5]) { room.setSettings('h', { speed: s }); assert.equal(room.settings.speed, s); }
  room.setSettings('h', { speed: 3 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  v = room.view('h').game;
  assert.deepEqual(v.speed, { ms: 3000, plays: 2, gapMs: 1000 });
  assert.equal(v.spotifyUri, null, 'a clip, not the full song: only a clip can be cut to the second');
  assert.ok(v.audio?.startsWith('https://clip/'), 'everyone gets the clip');
  room.setSettings('h', { speed: 0 }); // only in the lobby
  assert.equal(room.settings.speed, 3);
  room.destroy();
});

await test('“Only songs in common”: only songs at least two players have (in their lists or libraries)', async () => {
  const withClip = (x, i) => ({ ...x, deezerId: 500 + i, preview: `https://clip/${i}` });
  const shared = Array.from({ length: 6 }, (_, i) => T(`Common ${i}`, `Band ${i}`));
  const of = { h: [...lib('h', 20), ...shared].map(withClip), g: [...lib('g', 20), ...shared].map(withClip) };
  const room = new Room('COMN', { emit: () => {}, spotifyFor: (id) => ({ playlistTracks: async () => of[id], searchTrack: async () => null, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  for (const id of ['h', 'g']) {
    room.join({ id, name: id.toUpperCase(), spotify: true }, id);
    room.setSources(id, { liked: false, playlists: [{ id: 'p', name: 'P', total: 26 }] });
  }
  assert.equal(room.settings.sharedOnly, false);
  room.setSettings('h', { sharedOnly: 'yes' });
  assert.equal(room.settings.sharedOnly, false);
  room.setSettings('h', { sharedOnly: true, rounds: 10, noRepeats: false });
  // G also has "h song 3", in a list not picked for the game: it counts as in common too.
  room.players.get('g').index = new LibraryIndex();
  room.players.get('g').index.add([T('h song 3', 'h artist 3')], 'Old playlist');
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  const titles = room.game.rounds.map((r) => r.track.title).sort();
  assert.deepEqual(titles, [...shared.map((x) => x.title), 'h song 3'].sort(), 'the 7 songs in common, nothing else');
  assert.ok(room.game.warnings.some((w) => /Only found 7 playable songs in common/.test(w)), room.game.warnings.join(' | '));
  for (const r of room.game.rounds) assert.deepEqual([...r.owners].sort(), ['g', 'h'], 'the reveal says who has it');
  room.state = 'lobby';
  // Nothing in common: say so, and the game doesn't start.
  of.g = lib('g', 20).map(withClip);
  room.players.get('g').index = null;
  await room.start('h');
  assert.equal(room.state, 'lobby');
  assert.match(room.notice, /No songs in common/);
  room.destroy();
});

await test('a song added to someone’s liked songs: everyone is told, once, in their own language', async () => {
  const sent = [];
  const songs = lib('x', 10).map((x, i) => ({ ...x, deezerId: 1 + i, preview: 'https://clip' }));
  let fails = false;
  const spotify = { playlistTracks: async () => songs, likedAmong: async () => new Set(), saveTrack: async () => { if (fails) throw new Error('down'); }, unsaveTrack: async () => {}, searchTrack: async () => null };
  const room = new Room('LIKD', { emit: (sid, ev, data) => ev === 'room:liked' && sent.push([sid, data]), spotifyFor: (id) => (id === 'h' ? spotify : null), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  room.join({ id: 'h', name: 'H', spotify: true }, 'sock-h');
  room.join({ id: 'g', name: 'G', spotify: false, translate: false }, 'sock-g');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 10 }] });
  room.setSettings('h', { rounds: 3 });
  await room.start('h');
  const [r0, r1] = room.game.rounds;
  for (const r of [r0, r1]) r.track.spotifyId = 'a'.repeat(22);
  room.openQuestion();
  assert.equal(room.likedOnDeezer('g', 0), false, 'not before the answer: it would give it away');
  assert.equal((await room.likeTrack('h', 0)).ok, false);
  assert.equal(sent.length, 0);
  room.reveal();
  const original = r0.track.title;
  r0.tr = { titles: new Map([[original, 'Romaji']]), names: new Map() };
  room.players.get('h').index = null; // H doesn’t have it in a playlist
  assert.equal((await room.likeTrack('h', 0)).ok, true);
  assert.deepEqual(sent.sort(), [['sock-g', { from: 'h', title: original }], ['sock-h', { from: 'h', title: 'Romaji' }]]);
  sent.length = 0;
  await room.likeTrack('h', 0, false);
  await room.likeTrack('h', 0, true);
  assert.equal(sent.length, 0, 'not when it’s removed, nor a second time');
  assert.equal(room.likedOnDeezer('g', 0), true, 'another player, saved with the Deezer extension');
  assert.equal(room.likedOnDeezer('g', 0), false);
  assert.equal(room.likedOnDeezer('stranger', 0), false);
  assert.equal(room.likedOnDeezer('g', 99), false);
  assert.deepEqual(sent.map(([, d]) => d.from), ['g', 'g']);
  sent.length = 0;
  fails = true;
  room.game.index = 2; // the second song is over
  assert.equal((await room.likeTrack('h', 1)).ok, false);
  assert.equal(sent.length, 0, 'nothing when the save failed');
  room.destroy();
});

await test('reactions: once you’ve answered and at the reveal, to everyone at once (also those still guessing), as many as players like', async () => {
  const sent = [];
  const songs = lib('x', 10).map((x, i) => ({ ...x, deezerId: 1 + i, preview: 'https://clip' }));
  const room = new Room('REAC', { emit: (sid, ev, data) => ev === 'room:reaction' && sent.push([sid, data]), spotifyFor: () => ({ playlistTracks: async () => songs, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  room.join({ id: 'h', name: 'H', spotify: true }, 'sock-h');
  room.join({ id: 'g', name: 'G', spotify: false }, 'sock-g');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 10 }] });
  assert.equal(room.react('g', '🔥'), false, 'not in the lobby');
  room.setSettings('h', { rounds: 3 });
  await room.start('h');
  assert.equal(room.game.phase, 'countdown');
  assert.deepEqual(room.view('g').game.reactions, [], 'none during the countdown');
  room.openQuestion();
  const offered = room.view('g').game.reactions.map(([e]) => e);
  assert.equal(offered.length, REACTIONS_SHOWN);
  assert.deepEqual(room.view('h').game.reactions.map(([e]) => e), offered, 'the same for everyone (also those still guessing: they see the others’)');
  assert.ok(offered.every((e) => REACTION_POOL.some(([x]) => x === e)), 'picked from the pool');
  assert.equal(room.react('g', offered[0]), false, 'not before answering');
  room.answer('g', room.game.rounds[0].choices[0].id);
  assert.equal(room.game.phase, 'question', 'H is still guessing');
  assert.equal(room.react('g', REACTION_POOL.find(([e]) => !offered.includes(e))[0]), false, 'only the emojis on offer');
  const notNow = REACTION_POOL.map(([e]) => e).find((e) => !offered.includes(e));
  assert.equal(room.react('g', notNow), false, 'only the ones offered this time');
  assert.equal(room.react('g', offered[0]), true, 'once answered: yes, while the others guess');
  assert.deepEqual(sent.map(([sid]) => sid).sort(), ['sock-g', 'sock-h'], 'everyone sees it, also H who hasn’t answered');
  assert.deepEqual(sent[0][1], { from: 'g', emoji: offered[0] });
  assert.equal(room.react('h', offered[1]), false, 'H hasn’t answered yet');
  let ok = 0;
  for (let i = 0; i < 100; i++) ok += room.react('g', offered[1]) ? 1 : 0;
  assert.equal(ok, 100, 'no limit');
  room.reveal();
  assert.deepEqual(room.view('h').game.reactions.map(([e]) => e), offered, 'the same ones until the reveal ends');
  assert.equal(room.react('h', offered[2]), true, 'at the reveal, everyone can, answered or not');
  // Every song: new ones, at random, the same for everyone.
  const sets = new Set();
  for (let i = 0; i < 6; i++) {
    room.game.phase = 'countdown';
    room.openQuestion();
    const mine = room.view('h').game.reactions;
    assert.deepEqual(room.view('g').game.reactions, mine, 'the same for everyone');
    assert.equal(new Set(mine.map(([e]) => e)).size, REACTIONS_SHOWN, 'no emoji twice');
    sets.add(mine.map(([e]) => e).join(''));
  }
  assert.ok(sets.size > 1, 'they change from one song to the next');
  room.destroy();
});

await test('tonight’s scoreboard: points add up over the games, until the host ends the night', async () => {
  const room = new Room('NITE', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'Host', spotify: false }, 'h');
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'g');
  assert.equal(room.view('h').night, null, 'nothing before the first game');
  // Play a "game" by hand: the scores at the end are what counts.
  const play = (scores) => {
    room.state = 'playing';
    room.game = { rounds: [], index: 0 };
    for (const [id, s] of Object.entries(scores)) room.players.get(id).score = s;
    room.finish();
    room.finish(); // counted once, even if the end comes twice
    room.backToLobby('h');
  };
  play({ h: 3000, g: 2500 });
  play({ h: 1000, g: 4000 });
  room.join({ id: 'l', name: 'Late', spotify: false }, 'l'); // joins for the third game
  play({ h: 2000, g: 2000, l: 900 });
  const night = room.view('g').night;
  assert.equal(night.games, 3);
  assert.deepEqual(night.standings.map((x) => [x.name, x.points, x.wins, x.games]), [
    ['Guest', 8500, 2, 3],
    ['Host', 6000, 2, 3], // a tie at the top is a win for both
    ['Late', 900, 0, 1],
  ]);
  assert.equal(room.endNight('g'), false, 'only the host ends the night');
  room.state = 'playing';
  assert.equal(room.endNight('h'), false, 'not during a game');
  room.state = 'lobby';
  room.leave?.('l');
  assert.equal(room.endNight('h'), true);
  const v = room.view('g');
  assert.equal(v.night, null, 'a new night starts from zero');
  assert.equal(v.nightResult.id, 1);
  assert.equal(v.nightResult.games, 3);
  assert.equal(v.nightResult.standings[0].name, 'Guest', 'the champion');
  assert.equal(room.endNight('h'), false, 'nothing to end before another game');
  play({ h: 100, g: 0 });
  assert.equal(room.view('h').night.games, 1);
  assert.equal(room.view('h').night.standings[1].wins, 0, 'no win for 0 points');
  room.destroy();
});

await test('chat: to everyone in the room, cleaned up, the last messages kept for latecomers', () => {
  const sent = [];
  const room = new Room('CHAT', { emit: (sid, ev, data) => ev === 'room:chat' && sent.push([sid, data]), spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'Host', spotify: false }, 'sock-h');
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'sock-g');
  assert.equal(room.say('g', '   '), false, 'nothing to send');
  assert.equal(room.say('nobody', 'hi'), false, 'only players in the room');
  assert.equal(room.say('g', '  hello \n  there  '), true);
  assert.deepEqual(sent.map(([sid]) => sid).sort(), ['sock-g', 'sock-h'], 'everyone sees it');
  assert.equal(sent[0][1].text, 'hello there');
  assert.equal(sent[0][1].name, 'Guest');
  room.say('h', 'x'.repeat(1000));
  assert.equal(room.chatLog.at(-1).text.length, CHAT_MAX, 'long messages are cut');
  room.state = 'playing'; // also during a game
  assert.equal(room.say('h', 'GG'), true);
  for (let i = 0; i < 150; i++) room.say('h', `m${i}`);
  assert.equal(room.chatLog.length, CHAT_KEEP);
  assert.equal(room.chatLog.at(-1).text, 'm149');
  room.destroy();
});

await test('Japanese translation: each player’s own choice, on by default, switchable mid-game', async () => {
  const jp = Array.from({ length: 6 }, (_, i) => ({ ...T(`夜に駆ける${i}`, `ヨアソビ${i}`), deezerId: 900 + i, preview: 'https://clip' }));
  const sent = [];
  const room = new Room('JPTR', {
    emit: (sid, ev) => ev === 'room:state' && sent.push(sid), spotifyFor: () => ({ playlistTracks: async () => jp, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE },
    toEnglish: async (n) => `EN Yoasobi ${n.slice(-1)}`, romanizeTitle: async (x) => `romaji Yoru ${x.slice(-1)}`,
  });
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.join({ id: 'g', name: 'G', spotify: false, translate: false }, 'g'); // remembered from last time
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 6 }] });
  room.setSettings('h', { rounds: 3, noRepeats: false });
  assert.equal(room.view('h').translate, true, 'on by default');
  assert.equal(room.view('g').translate, false);
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  const seen = (id) => room.view(id).game.choices.map((c) => `${c.title} / ${c.artist}`);
  const translated = (id) => !seen(id).some(isJapanese) && seen(id).some((x) => /^romaji .* \/ EN /.test(x));
  const original = (id) => !seen(id).some((x) => /romaji|EN /.test(x)) && seen(id).some((x) => /^夜に駆ける\d \/ ヨアソビ/.test(x));
  assert.ok(translated('h'), seen('h').join(' | '));
  assert.ok(original('g'), seen('g').join(' | '));
  assert.ok(/^ヨアソビ/.test(room.game.rounds[0].track.artists[0]), 'the song itself keeps its name');
  sent.length = 0;
  room.setTranslate('h', false); // mid-game, for H only
  assert.ok(sent.length > 0, 'sent at once');
  assert.ok(original('h'));
  room.setTranslate('g', true);
  assert.ok(translated('g'));
  room.finish();
  assert.ok(room.view('g').final.tracks.every((x) => x.title.startsWith('romaji') && x.artists[0].startsWith('EN ')));
  assert.ok(room.view('h').final.tracks.every((x) => x.title.startsWith('夜に駆ける')));
  room.destroy();
});

await test('♥ to Deezer: the Deezer id of an answered song, known or looked up once', async () => {
  const songs = Array.from({ length: 6 }, (_, i) => ({ ...T(`Song ${i}`, `Artist ${i}`), preview: 'https://clip', ...(i % 2 ? {} : { deezerId: 500 + i }) }));
  let lookups = 0;
  const room = new Room('DZID', {
    emit: () => {}, spotifyFor: () => ({ playlistTracks: async () => songs, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE },
    toEnglish: async (n) => n, romanizeTitle: async (x) => x,
    findOnDeezer: async (t) => { lookups++; return t.title.endsWith('3') ? null : { deezerId: 900, preview: 'x' }; },
  });
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 6 }] });
  room.setSettings('h', { rounds: 6, noRepeats: false });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal((await room.deezerIdOf(0)).ok, false, 'not before the answer');
  room.state = 'final';
  assert.ok(room.game.rounds.length >= 3);
  for (let i = 0; i < room.game.rounds.length; i++) {
    const r = room.game.rounds[i];
    const res = await room.deezerIdOf(i);
    if (r.track.deezerId) assert.deepEqual(res, { ok: true, deezerId: String(r.track.deezerId) });
    else if (r.track.title.endsWith('3')) assert.match(res.error, /couldn’t be found on Deezer/);
    else assert.deepEqual(res, { ok: true, deezerId: '900' });
  }
  const before = lookups;
  const found = room.game.rounds.findIndex((r) => !r.track.deezerId && !r.track.title.endsWith('3'));
  if (found >= 0) await room.deezerIdOf(found);
  assert.equal(lookups, before, 'found once, then remembered');
  assert.equal((await room.deezerIdOf(99)).ok, false);
  room.destroy();
});

await test('↻ Refresh Deezer: new playlists show up, picked ones get their new size, deleted ones leave', async () => {
  const L = (id, name, total, extra = {}) => ({ id, kind: 'playlist', name, total, image: null, loved: false, ...extra });
  let lists = [L('1', 'Loved tracks', 10, { loved: true }), L('2', 'Road trip', 5), L('3', 'Old one', 4)];
  const linked = { '9': { id: '9', kind: 'album', name: 'An album', total: 12, image: null, loved: false } };
  const indexed = [];
  const deezer = {
    ...DEEZER_NONE,
    parseLink: async (x) => (x.includes('profile') ? { kind: 'profile', id: '77' } : { kind: 'album', id: '9' }),
    profile: async () => ({ profile: { id: '77', name: 'Maya', image: null }, playlists: lists.map((x) => ({ ...x })) }),
    collection: async (kind, id) => (linked[id] ? { ...linked[id] } : { error: 'gone' }),
    pages: async function* (kind, id) { indexed.push(id); yield []; },
  };
  const room = new Room('DZRF', { emit: () => {}, spotifyFor: () => null, deezer, indexPace: { spotify: 1, deezer: 1 } });
  room.join({ id: 'm', name: 'Maya', spotify: false }, 'm');
  assert.equal((await room.refreshDeezer('m')).ok, false, 'nothing to refresh yet');
  await room.addDeezer('m', 'https://www.deezer.com/profile/77');
  await room.addDeezer('m', 'https://www.deezer.com/album/9');
  room.toggleDeezer('m', '2');
  room.toggleDeezer('m', '3');
  const d = room.players.get('m').deezer;
  assert.deepEqual(d.picks.map((x) => x.id), ['1', '9', '2', '3']);
  await sleep(50);
  indexed.length = 0;
  // Meanwhile on Deezer: a new playlist, "Road trip" grew, "Old one" deleted, the album unchanged.
  lists = [L('1', 'Loved tracks', 10, { loved: true }), L('2', 'Road trip', 8), L('4', 'Brand new', 3)];
  const res = await room.refreshDeezer('m');
  assert.deepEqual(res, { ok: true, added: 1, removed: 1 });
  assert.deepEqual(d.available.map((x) => x.name), ['Loved tracks', 'Road trip', 'Brand new']);
  assert.deepEqual(d.picks.map((x) => `${x.id}:${x.total}`), ['1:10', '9:12', '2:8'], 'new one not picked, deleted one gone, new size');
  await sleep(50);
  assert.deepEqual(indexed.sort(), ['2', '4'], `only new or changed lists read again: ${indexed}`);
  room.state = 'playing';
  assert.equal((await room.refreshDeezer('m')).ok, false, 'lobby only');
  room.destroy();
});

await test('ending the night: a Best of over every round of every game', async () => {
  const room = new Room('NBST', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'Host', spotify: false }, 'h');
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'g');
  // A round as reveal() keeps it: who answered what, how fast.
  const round = (n, hRight, gRight) => ({
    track: { title: `Song ${n}`, artists: ['Someone'], image: null },
    owners: [n % 2 ? 'h' : 'g'],
    choices: [{ id: 'a', title: `Song ${n}`, correct: true }, { id: 'b', title: 'Nope', correct: false }],
    results: [
      { id: 'h', choiceId: hRight ? 'a' : 'b', correct: hRight, ms: 1500 + n * 10, points: hRight ? 800 : 0 },
      { id: 'g', choiceId: gRight ? 'a' : 'b', correct: gRight, ms: 2500 + n * 10, points: gRight ? 700 : 0 },
    ],
    missed: [],
  });
  const play = (rounds) => {
    room.state = 'playing';
    room.game = { rounds, index: rounds.length - 1 };
    for (const p of room.players.values()) p.score = rounds.filter((r) => r.results).reduce((s, r) => s + r.results.find((a) => a.id === p.id).points, 0);
    room.finish();
    room.backToLobby('h');
  };
  play([round(1, true, false), round(2, true, true), round(3, false, true), { track: { title: 'never played', artists: ['x'] }, owners: [], choices: [] }]);
  play([round(4, true, false), round(5, true, false), round(6, true, true)]);
  assert.equal(room.night.rounds.length, 6, 'only answered rounds, from both games');
  assert.equal(room.endNight('h'), true);
  const awards = room.view('g').nightResult.bestOf;
  assert.ok(awards.length > 0 && awards.length <= NIGHT_BEST_OF_SHOWN, `${awards.length} awards`);
  assert.deepEqual(room.view('h').nightResult.bestOf, awards, 'the same for everyone');
  for (const a of awards) assert.ok(a.icon && a.title && a.detail, JSON.stringify(a));
  const sharp = awards.find((a) => a.key === 'sharpest');
  if (sharp) assert.equal(sharp.detail, '5 of 6 right', 'over the whole night');
  const streak = awards.find((a) => a.key === 'streak');
  if (streak) assert.equal(streak.detail, '3 right in a row', 'across games: 4, 5, 6');
  assert.equal(room.night.rounds.length, 0, 'a new night starts from nothing');
  room.destroy();
});

await test('the host ends a game early: back to the lobby, not counted tonight', async () => {
  const songs = Array.from({ length: 12 }, (_, i) => ({ ...T(`Song ${i}`, `Artist ${i}`), deezerId: 300 + i, preview: 'https://clip' }));
  const room = new Room('ENDG', { emit: () => {}, spotifyFor: () => ({ playlistTracks: async () => songs, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  room.join({ id: 'h', name: 'Host', spotify: true }, 'h');
  room.join({ id: 'g', name: 'Guest', spotify: false }, 'g');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 12 }] });
  room.setSettings('h', { rounds: 5 });
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  room.players.get('h').score = 900;
  room.backToLobby('g');
  assert.equal(room.state, 'playing', 'only the host');
  room.backToLobby('h');
  assert.equal(room.state, 'lobby');
  assert.equal(room.game, null);
  assert.equal(room.players.get('h').score, 0);
  assert.match(room.view('g').notice, /Host ended the game early/);
  assert.equal(room.view('g').night, null, 'not on tonight’s scoreboard');
  // While it loads, too: the game never starts.
  const starting = room.start('h');
  assert.equal(room.state, 'loading');
  room.backToLobby('h');
  await starting;
  assert.equal(room.state, 'lobby');
  assert.equal(room.game, null);
  // A finished game counts, and "Back to lobby" from the end screen shows no notice.
  await room.start('h');
  assert.equal(room.notice, null, 'a new game clears it');
  room.finish();
  room.backToLobby('h');
  assert.equal(room.notice, null);
  assert.equal(room.view('h').night.games, 1);
  room.destroy();
});

await test('a player still reconnecting brings no songs to the game, and gets no game on tonight’s board', async () => {
  const withClip = (x, i) => ({ ...x, deezerId: 700 + i, preview: 'https://clip' });
  const of = { h: lib('h', 20).map(withClip), g: lib('g', 20).map(withClip) };
  const room = new Room('RECO', { emit: () => {}, spotifyFor: (id) => ({ playlistTracks: async () => of[id], likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (x) => x });
  for (const id of ['h', 'g']) {
    room.join({ id, name: id.toUpperCase(), spotify: true }, id);
    room.setSources(id, { liked: false, playlists: [{ id: 'p', name: 'P', total: 20 }] });
  }
  room.setSettings('h', { rounds: 10 });
  room.socketGone('g', 'g'); // G's page dropped: "Reconnecting…"
  assert.deepEqual(room.notReady().map((p) => p.id), [], 'not waited for either');
  await room.start('h');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.equal(room.game.rounds.length, 10);
  assert.ok(room.game.rounds.every((r) => r.track.title.startsWith('h ')), 'only the songs of players who are here');
  room.finish();
  assert.deepEqual(room.view('h').night.standings.map((x) => x.id), ['h']);
  room.destroy();
});

await test('songs a player leaves out never come up from their music; remembered; put back', async () => {
  const room = new Room('OUT1', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  const songs = Array.from({ length: 6 }, (_, i) => ({ clip: String(i).repeat(32), cover: null, title: `Tune ${i}`, artist: 'Band', album: null }));
  room.addLocal('g', songs);
  const key = (i) => trackKey(`Tune ${i}`, 'Band');
  room.setExcluded('g', key(0), true);
  room.setExcluded('g', key(1), true);
  room.setExcluded('g', key(2), true);
  room.setExcluded('g', key(2), false); // ticked again
  room.setExcluded('g', '', true); // nonsense: ignored
  assert.equal(room.view('g').players[0].excludedCount, 2);
  assert.equal(room.isExcluded('g', key(0)), true);
  assert.equal(room.isExcluded('g', key(2)), false);
  const { tracks } = await room.readMusic(room.players.get('g'));
  assert.deepEqual(tracks.map((t) => t.title).sort(), ['Tune 2', 'Tune 3', 'Tune 4', 'Tune 5']);
  assert.deepEqual(room.excludedOf('g').sort(), [key(0), key(1)].sort());
  // Next time (another room): back as they left it.
  const other = new Room('OUT2', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  other.join({ id: 'g', name: 'G', spotify: false }, 'g');
  other.restoreExcluded('g', [...room.excludedOf('g'), 42, '']);
  assert.equal(other.view('g').players[0].excludedCount, 2, 'only real keys');
  // "Untick all" / "Tick all": many at once, in one update.
  let updates = 0;
  const before = room.broadcast.bind(room);
  room.broadcast = () => { updates++; before(); };
  room.setExcludedMany('g', [key(3), key(4), key(5), 7, ''], true);
  assert.equal(updates, 1, 'one update for the whole list');
  assert.equal(room.excludedOf('g').length, 5);
  assert.deepEqual((await room.readMusic(room.players.get('g'))).tracks.map((t) => t.title), ['Tune 2']);
  room.setExcludedMany('g', [key(4), key(5)], false);
  assert.equal(room.excludedOf('g').length, 3);
  room.broadcast = before;
  room.clearExcluded('g');
  assert.equal(room.excludedOf('g'), null, 'all put back');
  assert.equal(room.view('h')?.players[0].excludedCount, undefined, 'others don’t see it');
  room.destroy();
  other.destroy();
});

await test('the long lists of a player’s own music are sent in the lobby only, not with every update of a game', () => {
  const room = new Room('TRIM', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  room.addLocal('g', [{ clip: '1'.repeat(32), cover: null, title: 'Tune', artist: 'Band', album: null }]);
  room.players.get('g').deezer = { profile: null, available: [{ id: '1', name: 'List', total: 5 }], picks: [] };
  const me = () => room.view('g').players[0];
  assert.equal(me().local.songs.length, 1);
  assert.equal(me().deezer.available.length, 1);
  room.state = 'playing';
  assert.equal(me().local.songs, undefined);
  assert.equal(me().local.count, 1, 'the count stays');
  assert.equal(me().deezer.available, undefined);
  room.state = 'lobby';
  assert.equal(me().local.songs.length, 1, 'back in the lobby: there again');
  room.destroy();
});

await test('a Spotify list, page by page, in order (playlist or Liked Songs)', async () => {
  const client = new SpotifyClient({ accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 3600_000 }, 'id');
  const asked = [];
  const item = (i) => ({ track: { type: 'track', id: `${String(i).padStart(22, 'a')}`, name: `Song ${i}`, artists: [{ name: 'A' }], album: { name: 'B', images: [] }, duration_ms: 1000 } });
  client.get = async (url) => {
    asked.push(url);
    if (url.startsWith('/playlists/p1/items')) throw Object.assign(new Error('gone'), { status: 404 });
    const o = Number(new URLSearchParams(url.split('?')[1]).get('offset'));
    return { total: 120, items: Array.from({ length: Math.min(50, 120 - o) }, (_, k) => item(o + k)) };
  };
  const p1 = await client.listPage('p1', 0);
  assert.deepEqual([p1.songs.length, p1.next, p1.total], [50, 50, 120]);
  assert.equal(p1.songs[0].title, 'Song 0');
  assert.ok(asked.includes('/playlists/p1/tracks?limit=50&offset=0&market=from_token'), 'falls back to /tracks');
  const last = await client.listPage('liked', 100);
  assert.deepEqual([last.songs.length, last.next], [20, null]);
  assert.equal(asked.at(-1), '/me/tracks?limit=50&offset=100&market=from_token');
});

await test('greyed-out Spotify songs (not playable here) never play as full songs, unless another version is found', async () => {
  // What Spotify says, read with market=from_token
  const raw = (i, playable) => ({ type: 'track', id: `gal${i}`.padEnd(22, 'x'), name: `Galaxy ${i}`, artists: [{ name: `Band ${i}` }], album: { name: 'G', images: [] }, duration_ms: 1000, is_playable: playable });
  assert.equal(normalizeSpotifyTrack(raw(1, false)).unplayable, true);
  assert.equal(normalizeSpotifyTrack({ ...raw(2, true), is_playable: undefined, restrictions: { reason: 'market' } }).unplayable, true);
  assert.equal(normalizeSpotifyTrack(raw(3, true)).unplayable, undefined);
  const songs = Array.from({ length: 30 }, (_, i) => normalizeSpotifyTrack(raw(i, i >= 20)));
  const searched = [];
  const client = () => ({
    playlistTracks: async () => songs,
    // Only "Galaxy 5" has another version that plays.
    searchTrack: async (x) => { searched.push(x.title); return x.title === 'Galaxy 5' ? { spotifyId: 'other5'.padEnd(22, 'y'), durationMs: 1000 } : null; },
  });
  const room = new Room('GREY', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.setAudio('h', 'spotify');
  room.setSources('h', { liked: false, playlists: [{ id: 'p', name: 'P', total: 30 }] });
  room.setSettings('h', { rounds: 11, noRepeats: false });
  for (let game = 0; game < 3; game++) {
    await room.start('h');
    assert.equal(room.state, 'playing', room.notice || '');
    const titles = room.game.rounds.map((r) => r.track.title);
    assert.equal(titles.length, 11, 'the 10 playable songs + the one found elsewhere');
    for (const r of room.game.rounds) {
      const n = Number(r.track.title.split(' ')[1]);
      assert.ok(n >= 20 || n === 5, `${r.track.title} can't be played`);
      if (n === 5) assert.equal(publicTrack(r.track).spotifyId, 'other5'.padEnd(22, 'y'), 'the version that plays');
    }
    room.state = 'lobby';
  }
  assert.equal(publicTrack(songs[0]).spotifyId, null, 'a greyed-out id is never sent to play');
  room.destroy();
});

await test('songs from files: Remove all, back from memory, and “who has it”', () => {
  const room = new Room('LOC2', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  room.addLocal('g', [{ clip: 'a'.repeat(32), cover: null, title: 'Midnight City', artist: 'M83', album: null }]);
  room.clearLocal('g');
  assert.equal(room.localOf('g'), null, 'Remove all');
  room.restoreLocal('g', [{ clip: 'a'.repeat(32), cover: null, title: 'Midnight City', artist: 'M83', album: null }]);
  assert.equal(room.localOf('g').length, 1, 'back from memory');
  assert.deepEqual(room.holdersOf(T('Midnight City', 'M83')).map((h) => h.where), [['files']]);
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

await test('songs heard are remembered on this computer: a new launch (new room) doesn’t bring them back', async () => {
  const file = tmpFile('heard-1');
  const songs = lib('x', 30).map((t, i) => ({ ...t, spotifyId: String(i).padStart(22, '0'), deezerId: 1, preview: 'https://clip' }));
  const client = () => ({ liked: async () => songs, playlistTracks: async () => [], likedAmong: async () => new Set() });
  const launch = async (n, played = 10) => {
    const room = new Room(`HRD${n}`, { emit: () => {}, spotifyFor: client, history: createHistory(file), deezer: { ...DEEZER_NONE }, toEnglish: async (x) => x, romanizeTitle: async (t) => t });
    room.join({ id: 'h', name: 'H', spotify: true }, 'h');
    room.setSources('h', { liked: true, likedTotal: 30, playlists: [] });
    room.setSettings('h', { rounds: 10 });
    await room.start('h');
    const keys = room.game.rounds.map((r) => r.track.key);
    for (let i = 0; i < played; i++) { room.game.index = i; room.openQuestion(); }
    room.destroy();
    return keys;
  };
  const seen = [...await launch(1), ...await launch(2), ...await launch(3)];
  assert.equal(new Set(seen).size, 30, '3 launches: every song once');
  assert.equal(createHistory(file).heard().size, 30);
  // A game ended after 2 songs: the 8 that never played aren't used up.
  fs.rmSync(file);
  const cut = await launch(4, 2);
  assert.deepEqual([...createHistory(file).heard().keys()], cut.slice(0, 2));
  fs.writeFileSync(file, 'not json');
  assert.equal(createHistory(file).heard().size, 0, 'a damaged file: starts afresh');
  fs.rmSync(file);
});

await test('🔁 songs can come back at any time, as often as any song of the list: not every game', async () => {
  // Games in a row, one song per player each: once every song was heard, the 🔁 one used to come up every time.
  for (const [size, runs] of [[5, 1500], [10, 3000]]) {
    const contribs = ['a', 'b', 'c', 'd'].map((id) => ({ playerId: id, tracks: lib(id, size) }));
    const loop = contribs[0].tracks[0].key;
    const avoid = new Map();
    let came = 0;
    let twice = 0;
    let last = false;
    for (let g = 0; g < runs; g++) {
      const { picked } = await pickBalanced(contribs, { want: 4, isPlayable: yes, avoid, keep: new Set([loop]) });
      const now = picked.some((t) => t.key === loop);
      if (now) came++;
      if (now && last) twice++;
      last = now;
      for (const t of picked) markHeard(avoid, t.key);
    }
    const rate = came / runs;
    assert.ok(rate > 0.7 / size && rate < 1.35 / size, `${size} songs each: in ${(rate * 100).toFixed(1)}% of games, expected about ${100 / size}%`);
    assert.ok(twice > 0, 'it can come back in the very next game');
  }
  // While new songs are left: it comes back, the other heard ones still wait.
  const songs = lib('x', 40);
  const avoid = new Map(songs.slice(0, 20).map((t) => [t.key, 1]));
  const keep = new Set(songs.slice(0, 5).map((t) => t.key));
  const n = { keep: 0, fresh: 0, heard: 0 };
  for (let run = 0; run < 400; run++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: songs }], { want: 5, isPlayable: yes, avoid, keep });
    assert.equal(new Set(picked.map((t) => t.key)).size, 5, 'never twice in one game');
    for (const t of picked) n[keep.has(t.key) ? 'keep' : avoid.has(t.key) ? 'heard' : 'fresh']++;
  }
  assert.equal(n.heard, 0);
  assert.ok(n.keep > 170 && n.keep < 330, `5 of 40 songs: about 250 of the 2000 picks (${n.keep})`);
  // Also when two players have it (songs in common otherwise wait for the players' own songs).
  const shared = songs[0];
  let came = 0;
  for (let run = 0; run < 200; run++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: songs.slice(0, 12) }, { playerId: 'b', tracks: [shared, ...lib('y', 12)] }], { want: 6, isPlayable: yes, avoid, keep });
    if (picked.some((t) => t.key === shared.key)) came++;
  }
  assert.ok(came > 20, `a shared 🔁 song comes up too (${came}/200)`);
});

await test('🔁 on a pasted song: it doesn’t take over once everything was heard', async () => {
  const ids = Array.from({ length: 100 }, (_, i) => `q${String(i).padStart(21, '0')}`);
  const room = new Room('LOOP', { emit: () => {}, spotifyFor: () => null, publicLookup: async (list) => list.map((id) => ({ ...T(`Song ${id}`, `Artist ${id}`), spotifyId: id })), deezer: { ...DEEZER_NONE } });
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  room.addPasted('g', ids.map((id) => `https://open.spotify.com/track/${id}`).join('\n'));
  await sleep(20);
  const p = room.players.get('g');
  await room.learnPasted(p.pasted, ids);
  for (const id of ids) markHeard(room.played, p.pasted.known.get(id).key);
  const loop = p.pasted.known.get(ids[7]).key;
  room.setKept('g', loop, true);
  let came = 0;
  for (let i = 0; i < 1000; i++) if ((await room.samplePasted(p)).some((t) => t.key === loop)) came++;
  assert.ok(came > 130 && came < 280, `in about 20 of 100 samples, like any song (${came}/1000)`);
  room.destroy();
});

await test('files added to a list: old and new songs mixed, not only the new ones', async () => {
  const song = (name, i) => ({ clip: String(i).padStart(32, name === 'old' ? '1' : '2'), cover: null, title: `${name} ${i}`, artist: `${name} artist ${i}`, album: null });
  const old = Array.from({ length: 32 }, (_, i) => song('old', i));
  const fresh = Array.from({ length: 13 }, (_, i) => song('new', i));
  const file = path.join(os.tmpdir(), `earworm-mix-${process.pid}.json`);
  let olds = 0;
  const games = 40;
  for (let run = 0; run < games; run++) {
    // 28 of the 32 old ones were heard on earlier evenings.
    fs.writeFileSync(file, JSON.stringify({ songs: old.slice(0, 28).map((x) => [trackKey(x.title, x.artist), 1]) }));
    const history = createHistory(file);
    const room = new Room('NEWF', { emit: () => {}, spotifyFor: () => null, history, deezer: { ...DEEZER_NONE }, toEnglish: async (x) => x, romanizeTitle: async (x) => x });
    room.nextRound = async () => {}; // only the draw matters here
    room.join({ id: 'g', name: 'G', spotify: false }, 'g');
    room.setSettings('g', { rounds: 10 });
    room.restoreLocal('g', old); // back from another day: that's not adding
    assert.equal(history.heard().size, 28);
    const play = async () => {
      await room.start('g');
      const titles = room.game.rounds.map((r) => r.track.title);
      Object.assign(room, { state: 'lobby', game: null });
      return titles;
    };
    const before = await play();
    room.addLocal('g', old.slice(0, 5)); // nothing new in there
    assert.equal(history.heard().size, 28);
    for (const x of fresh) room.addLocal('g', [x]); // the page sends them one by one
    const after = await play();
    assert.ok(!after.some((t) => before.includes(t)), 'the songs of the game just before still wait');
    olds += after.filter((t) => t.startsWith('old')).length;
    const left = [...createHistory(file).heard().keys()];
    assert.ok(left.every((k) => before.some((x) => k === trackKey(x, x.replace(' ', ' artist ')))), 'on disk too (for the next launches): only the game just before still counts as heard');
    room.destroy();
  }
  fs.rmSync(file);
  // 22 old songs and 13 new ones can come up: about 6.3 old ones per game of 10.
  assert.ok(olds / games > 5 && olds / games < 7.6, `${olds / games} old songs per game`);
});

await test('a new Deezer or Spotify list: the older ones, mostly heard, are mixed with it; not each launch', async () => {
  const of = (name, n, at) => Array.from({ length: n }, (_, i) => ({ ...T(`${name} ${i}`, `${name} artist ${i}`), spotifyId: `${name}${i}`.padEnd(22, 'z'), deezerId: at + i, preview: 'https://clip' }));
  const music = { 1: of('old', 40, 1000), 2: of('new', 20, 2000), 3: of('big', 200, 3000) };
  const file = path.join(os.tmpdir(), `earworm-lists-${process.pid}.json`);
  const setup = (heard, used) => {
    fs.writeFileSync(file, JSON.stringify({ songs: heard.map((t) => [t.key, 1]) }));
    const deezer = { ...DEEZER_NONE, parseLink: async (id) => ({ kind: 'playlist', id }), collection: async (kind, id) => ({ id, kind, name: id, total: music[id].length, image: null }), tracks: async (kind, id) => music[id], track: async () => of('single', 1, 9000)[0] };
    const kept = [];
    const history = createHistory(file);
    const room = new Room('NEWL', { emit: () => {}, history, deezer, keepLists: (id, lists) => kept.push(lists), spotifyFor: () => ({ playlistTracks: async (id) => music[id], likedAmong: async () => new Set() }), toEnglish: async (x) => x, romanizeTitle: async (x) => x });
    room.nextRound = async () => {}; // only the draw matters here
    room.join({ id: 'g', name: 'G', spotify: true }, 'g');
    room.setSettings('g', { rounds: 10 });
    room.restoreLists('g', used);
    const play = async () => {
      await room.start('g');
      assert.equal(room.state, 'playing', room.notice || '');
      const titles = room.game.rounds.map((r) => r.track.title);
      Object.assign(room, { state: 'lobby', game: null });
      return titles;
    };
    const spotify = (...ids) => room.setSources('g', { playlists: ids.map((id) => ({ id: String(id), name: `P${id}`, total: music[id].length })) });
    return { room, history, kept, play, spotify };
  };
  const olds = async (games, add, used, first) => {
    let n = 0;
    for (let i = 0; i < games; i++) {
      const s = setup(music[1].slice(0, 36), used);
      if (first) await first(s);
      await add(s);
      n += (await s.play()).filter((t) => t.startsWith('old')).length;
    }
    return n / games;
  };
  const even = (n, what) => assert.ok(n > 4.8 && n < 7.8, `${what}: ${n} old songs per game of 10`);
  // On another day: the old list was played with before, the other is new.
  even(await olds(30, (s) => s.spotify(1, 2), ['spotify:1']), 'Spotify');
  even(await olds(30, async (s) => { await s.room.addDeezer('g', '1'); await s.room.addDeezer('g', '2'); }, ['deezer:playlist:1']), 'Deezer');
  // The same evening, after a game with the old list alone.
  even(await olds(30, (s) => s.spotify(1, 2), undefined, async (s) => { s.spotify(1); await s.play(); }), 'same evening');
  // Both lists played with before: ticked again at a new launch, the songs heard still wait.
  assert.ok((await olds(20, (s) => s.spotify(1, 2), ['spotify:1', 'spotify:2'])) < 4.1, 'only the 4 old songs never heard');
  // A big list with most songs left goes on as it was: nothing heard comes back early.
  const big = setup(music[3].slice(0, 60), ['spotify:3']);
  big.spotify(3, 2);
  const heard = new Set(music[3].slice(0, 60).map((t) => t.title));
  assert.ok(!(await big.play()).some((t) => heard.has(t)));
  assert.equal(big.history.heard().size, 60);
  assert.deepEqual(big.kept.at(-1), ['spotify:3', 'spotify:2'], 'remembered for the next launches');
  // Files added next to a list that was mostly heard: that list is mixed again too.
  const files = setup(music[1].slice(0, 36), ['spotify:1']);
  files.spotify(1);
  files.room.addLocal('g', [{ clip: '3'.repeat(32), cover: null, title: 'File', artist: 'Someone', album: null }]);
  await files.play();
  assert.ok(files.history.heard().size <= 10, 'only the last songs heard still wait');
  fs.rmSync(file);
});

await test('random: every song, place and answer has the same chance', async () => {
  // How far the counts are from equal, in standard deviations: over 6 is chance about once in a
  // hundred million runs, so a failure here is a bug and not bad luck.
  const even = (counts, what) => {
    const mean = counts.reduce((s, x) => s + x, 0) / counts.length;
    const chi = counts.reduce((s, x) => s + (x - mean) ** 2 / mean, 0);
    const df = counts.length - 1;
    const z = ((chi / df) ** (1 / 3) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
    assert.ok(z < 6, `${what}: ${counts.join(' ')}`);
  };
  const tracks = Array.from({ length: 80 }, (_, i) => T(`S${i}`, `A${i}`));
  const drawn = new Map(tracks.map((t) => [t.key, 0]));
  const place = new Array(10).fill(0); // where in the game the first song of the list plays
  const spot = new Array(4).fill(0); // which answer is the right one
  for (let i = 0; i < 4000; i++) {
    const { picked } = await pickBalanced([{ playerId: 'a', tracks }], { want: 10, isPlayable: async () => ({}) });
    picked.forEach((t, k) => {
      drawn.set(t.key, drawn.get(t.key) + 1);
      if (t.key < tracks[40].key) place[k]++;
    });
    spot[makeChoices(tracks[i % 80], tracks, [], 4).findIndex((c) => c.correct)]++;
  }
  even([...drawn.values()], 'songs');
  even(place, 'places in the game');
  even(spot, 'right answers');
});

await test('random: a list that starts again: no song from the game just before, and not the same groups', async () => {
  for (const [size, want] of [[45, 10], [15, 5]]) {
    const tracks = Array.from({ length: size }, (_, i) => T(`S${i}`, `A${i}`));
    const avoid = new Map();
    let before = new Set();
    const groups = new Set();
    for (let game = 0; game < 200; game++) {
      const { picked } = await pickBalanced([{ playerId: 'a', tracks }], { want, isPlayable: async () => ({}), avoid });
      assert.equal(picked.length, want);
      assert.ok(!picked.some((t) => before.has(t.key)), `${size} songs, game ${game + 1}: a song from the game just before`);
      for (const t of picked) markHeard(avoid, t.key);
      const times = tracks.map((t) => avoid.get(t.key) || 0);
      assert.ok(Math.max(...times) - Math.min(...times) <= 1, 'every song once before any comes twice');
      before = new Set(picked.map((t) => t.key));
      groups.add([...before].sort().join());
    }
    assert.ok(groups.size > 150, `${size} songs: ${groups.size} different groups in 200 games`);
  }
});

await test('random: an artist with many songs is spread over the games, not piled up at the end', async () => {
  const mine = (who, n, big) => Array.from({ length: n }, (_, i) => T(`${who}${i}`, i < big ? 'Big' : `${who} artist ${i}`));
  // One player with 30 songs out of 150 by the same artist; three players who all like the same one.
  for (const lists of [[mine('a', 150, 30)], ['a', 'b', 'c'].map((who) => mine(who, 100, 25))]) {
    const contribs = lists.map((tracks, i) => ({ playerId: `p${i}`, tracks }));
    const avoid = new Map();
    const games = Math.ceil(lists.flat().length / 10) * 2; // everything twice
    for (let game = 0; game < games; game++) {
      const { picked } = await pickBalanced(contribs, { want: 10, isPlayable: async () => ({}), avoid });
      const big = picked.filter((t) => t.artists[0] === 'Big').length;
      assert.ok(big <= 8, `game ${game + 1} of ${games}, ${lists.length} players: ${big} songs by the same artist`);
      for (const t of picked) markHeard(avoid, t.key);
    }
  }
});

await test('🔁 songs: kept per player, remembered, only their own browser is told', async () => {
  const room = new Room('KEP1', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'g', name: 'G', spotify: false }, 'g');
  room.join({ id: 'h', name: 'H', spotify: false }, 'h');
  room.addLocal('g', [{ clip: '1'.repeat(32), cover: null, title: 'Tune', artist: 'Band', album: null }]);
  const key = trackKey('Tune', 'Band');
  room.setKept('g', key, true);
  room.setKept('g', '', true); // nonsense: ignored
  assert.deepEqual(room.keptOf('g'), [key]);
  assert.equal(room.isKept('g', key), true);
  assert.equal(room.isKept('h', key), false);
  assert.ok(room.keptSongs().has(key));
  assert.equal(room.view('g').players.find((p) => p.id === 'g').local.songs[0].keep, true);
  assert.equal(room.view('h').players.find((p) => p.id === 'g').local.songs, undefined);
  const other = new Room('KEP2', { emit: () => {}, spotifyFor: () => null, deezer: { ...DEEZER_NONE } });
  other.join({ id: 'g', name: 'G', spotify: false }, 'g');
  other.restoreKept('g', [key, 42, '']);
  assert.deepEqual(other.keptOf('g'), [key]);
  room.setKept('g', key, false);
  assert.equal(room.keptOf('g'), null);
  room.destroy();
  other.destroy();
});

await test('every song has the same chance, in a short playlist or a long one', async () => {
  const long = Array.from({ length: 2000 }, (_, i) => T(`Long ${i}`, `LA ${i}`));
  const short = Array.from({ length: 30 }, (_, i) => T(`Short ${i}`, `SA ${i}`));
  const client = () => ({ liked: async () => shuffle(long).slice(0, 200), playlistTracks: async () => short });
  const room = new Room('ODDS', { emit: () => {}, spotifyFor: client, deezer: { ...DEEZER_NONE } });
  room.join({ id: 'h', name: 'H', spotify: true }, 'h');
  room.setSources('h', { liked: true, likedTotal: 2000, playlists: [{ id: 'p1', name: 'P', total: 30 }] });
  let fromShort = 0;
  for (let run = 0; run < 300; run++) {
    const { tracks } = await room.readMusic(room.players.get('h'));
    const { picked } = await pickBalanced([{ playerId: 'h', tracks }], { want: 10, isPlayable: yes });
    fromShort += picked.filter((t) => t.title.startsWith('Short')).length;
  }
  // 30 of 2030 songs: 1.5% of 3000 picks, about 44 (it was about 390 before).
  assert.ok(fromShort > 15 && fromShort < 85, `${fromShort} of 3000 from the short list`);
  room.destroy();
});

await test('artists heard lately wait for the others', async () => {
  const by = async (count) => {
    const songs = Array.from({ length: 40 }, (_, i) => T(`S ${i}`, i < count ? 'Same Artist' : `Other ${i}`));
    const { picked } = await pickBalanced([{ playerId: 'a', tracks: songs }], { want: 10, isPlayable: yes, avoid: new Map([[songs[0].key, 1]]) });
    return picked.filter((t) => t.artists[0] === 'Same Artist').length;
  };
  let half = 0;
  for (let run = 0; run < 40; run++) {
    assert.equal(await by(4), 0, 'a few songs: they wait');
    half += await by(20);
  }
  // Half of the list: waiting would leave whole games of that artist for the end.
  assert.ok(half / 40 > 3 && half / 40 < 6, `${half / 40} songs out of 10`);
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

await test('whose music: one player’s songs only, for everyone', async () => {
  const of = { a: lib('a', 30), b: [...lib('b', 30), ...lib('a', 30).slice(0, 6)], c: [] };
  const asked = [];
  const mk = (code) => {
    const room = new Room(code, { emit: () => {}, spotifyFor: (id) => ({ playlistTracks: async () => { asked.push(id); return of[id].map((t, i) => ({ ...t, spotifyId: `${id}${i}`, preview: 'https://clip', deezerId: 1 })); }, searchTrack: async () => null, likedAmong: async () => new Set() }), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
    for (const id of ['a', 'b', 'c']) {
      room.join({ id, name: id.toUpperCase(), spotify: true }, id);
      if (id !== 'c') room.setSources(id, { liked: false, playlists: [{ id: `pl${id}`, name: 'x', total: of[id].length }] });
      room.setReady(id, true);
    }
    return room;
  };
  const room = mk('FROM');
  room.setSettings('b', { onlyFrom: 'b' });
  assert.equal(room.settings.onlyFrom, null, 'only the host chooses');
  room.setSettings('a', { onlyFrom: 'nobody' });
  assert.equal(room.settings.onlyFrom, null);
  room.setSettings('a', { onlyFrom: 'b', charts: true, rounds: 10 });
  asked.length = 0;
  await room.start('a');
  assert.equal(room.state, 'playing', room.notice || '');
  assert.deepEqual([...new Set(room.game.rounds.flatMap((r) => r.owners))], ['b'], 'not the host’s, nor the Top Charts');
  assert.equal(room.game.rounds.length, 10);
  assert.ok(asked.includes('b'));
  assert.equal(room.view('c').players.length, 3, 'everyone plays');
  room.destroy();
  // With "only songs in common": the songs of that player that someone else has.
  const shared = mk('FROS');
  shared.setSettings('a', { onlyFrom: 'b', sharedOnly: true, rounds: 10 });
  await shared.start('a');
  assert.equal(shared.game?.rounds.length, 6, shared.notice || '');
  assert.ok(shared.game.rounds.every((r) => r.owners.includes('a') && r.owners.includes('b')));
  shared.destroy();
  // Nothing added, or gone: said, and back to everyone's.
  const none = mk('FRON');
  none.setSettings('a', { onlyFrom: 'c' });
  await none.start('a');
  assert.equal(none.state, 'lobby');
  assert.match(none.notice, /C hasn’t added any music yet/);
  none.remove('c');
  assert.equal(none.settings.onlyFrom, null);
  none.setSettings('a', { onlyFrom: 'b' });
  none.setSettings('a', { onlyFrom: null });
  assert.equal(none.settings.onlyFrom, null);
  none.destroy();
});

await test('someone with 10 songs for 25 rounds: the others play more, the game stops there, or their songs loop', async () => {
  const game = (runOut, { mine = 10, pal = 200, want = 50, ...opts } = {}) => pickBalanced([{ playerId: 'me', tracks: lib('me', mine) }, { playerId: 'pal', tracks: lib('pal', pal) }], { want, isPlayable: yes, runOut, ...opts });
  const of = (picked, id) => picked.filter((t) => t.drawnFor === id);
  const fill = await game('fill');
  assert.deepEqual([of(fill.picked, 'me').length, of(fill.picked, 'pal').length], [10, 40]);
  assert.deepEqual(fill.short, [{ id: 'me', found: 10, missing: 15 }]);
  const stop = await game('stop');
  assert.deepEqual([of(stop.picked, 'me').length, of(stop.picked, 'pal').length], [10, 25]);
  assert.equal(new Set(stop.picked.map((t) => t.key)).size, 35, 'every song once');
  const orders = new Set();
  for (let run = 0; run < 60; run++) {
    const { picked } = await game('loop');
    const line = of(picked, 'me').map((t) => t.key);
    assert.deepEqual([line.length, of(picked, 'pal').length, picked.length], [25, 25, 50]);
    for (const part of [line.slice(0, 10), line.slice(10, 20)]) assert.equal(new Set(part).size, 10, 'all of them before any comes back');
    assert.equal(new Set(line.slice(20)).size, 5);
    assert.notDeepEqual(line.slice(0, 10), line.slice(10, 20), 'a new order');
    for (let i = 1; i < line.length; i++) assert.ok(!line.slice(Math.max(0, i - 3), i).includes(line[i]), 'never just heard');
    for (let i = 1; i < 50; i++) assert.notEqual(picked[i].key, picked[i - 1].key);
    assert.equal(new Set(of(picked, 'pal').map((t) => t.key)).size, 25, 'the other’s songs don’t repeat');
    orders.add(line.join());
  }
  assert.ok(orders.size > 55, 'random each game');
  // Both short, one song only, nothing to loop, songs in common first, and enough songs for everyone.
  assert.equal((await game('loop', { mine: 10, pal: 7 })).picked.length, 50);
  assert.equal((await game('stop', { mine: 10, pal: 7 })).picked.length, 17);
  assert.equal(of((await game('loop', { mine: 1, want: 10 })).picked, 'me').length, 5);
  const none = await game('loop', { want: 10, isPlayable: async (t) => (t.key.startsWith('me') ? null : {}) });
  assert.deepEqual([of(none.picked, 'me').length, of(none.picked, 'pal').length], [0, 10], 'no song that can be played: the others');
  const both = lib('common', 4);
  const first = await pickBalanced([{ playerId: 'me', tracks: [...lib('me', 3), ...both] }, { playerId: 'pal', tracks: [...lib('pal', 100), ...both] }], { want: 40, preferShared: true, isPlayable: yes, runOut: 'loop' });
  assert.equal(first.picked.length, 40);
  assert.ok(first.picked.slice(0, 2).every((t) => t.owners.length > 1), 'songs in common still open the game');
  for (const o of ['stop', 'loop']) assert.equal(new Set((await game(o, { want: 20 })).picked.map((t) => t.key)).size, 20, 'enough songs: nothing changes');
});

await test('games that can’t be split evenly: nobody is left out several times in a row', async () => {
  const songs = (id, n) => ({ playerId: id, tracks: lib(id, n) });
  const play = async (players, want, games, owed) => {
    const out = [];
    for (let g = 0; g < games; g++) {
      const { picked } = await pickBalanced(players.map((id) => songs(id, 40)), { want, isPlayable: yes, owed });
      out.push(players.map((id) => picked.filter((t) => t.drawnFor === id).length));
    }
    return out;
  };
  const sum = (games, i) => games.reduce((n, g) => n + g[i], 0);
  for (let run = 0; run < 20; run++) {
    const one = await play(['me', 'pal'], 1, 10, new Map());
    for (let g = 0; g < 10; g += 2) assert.equal(one[g][0] + one[g + 1][0], 1, `1 song, two players: every other game (${one.map((x) => x[0]).join('')})`);
    const three = await play(['a', 'b', 'c'], 10, 6, new Map());
    for (const i of [0, 1, 2]) assert.equal(sum(three, i), 20, '10 songs, three players: even after three games');
  }
  // Also when Earworm is started again between the games (new room, new player ids, same names).
  const file = tmpFile('owed');
  const turns = [];
  for (let g = 0; g < 8; g++) {
    const room = new Room(`OWE${g}`, { emit: () => {}, spotifyFor: () => null, history: createHistory(file), publicLookup: async (l) => l.map((id) => ({ ...T(`Song ${id}`, `Artist ${id}`), spotifyId: id, deezerId: 1, preview: 'https://clip' })), deezer: { ...DEEZER_NONE }, toEnglish: async (n) => n, romanizeTitle: async (t) => t });
    const ids = ['x', 'y'].map((p) => `${p}${g}`);
    ids.forEach((id, i) => room.join({ id, name: ['Me', 'Pal'][i], spotify: false }, id));
    ids.forEach((id, i) => room.addPasted(id, Array.from({ length: 6 }, (_, n) => `https://open.spotify.com/track/${i}${n}${'z'.repeat(20)}`).join('\n')));
    await sleep(30);
    room.setSettings(ids[0], { rounds: 1 });
    room.setReady(ids[1], true);
    await room.start(ids[0]);
    assert.equal(room.state, 'playing', room.notice || '');
    turns.push(ids.indexOf(room.game.rounds[0].owners[0]));
    room.destroy();
  }
  for (let g = 0; g < 8; g += 2) assert.equal(turns[g] + turns[g + 1], 1, `every other launch: ${turns.join('')}`);
  fs.rmSync(file, { force: true });
  // Who starts is still a matter of chance, and someone who joins later isn't owed the games before.
  const first = [];
  for (let i = 0; i < 200; i++) first.push((await play(['me', 'pal'], 1, 1, new Map()))[0][0]);
  const mine = first.filter(Boolean).length;
  assert.ok(mine > 60 && mine < 140, `${mine} of 200`);
  const owed = new Map();
  await play(['me', 'pal'], 1, 9, owed);
  const late = await play(['me', 'pal', 'new'], 1, 9, owed);
  assert.ok(sum(late, 2) >= 2 && sum(late, 2) <= 4, `${sum(late, 2)} of 9`);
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

await test('an empty or malformed message is dropped: the server and its games go on', async () => {
  const c = await client();
  const { ok } = await emit(c, 'room:create', { name: 'Odd' });
  assert.equal(ok, true);
  const events = [...fs.readFileSync(path.join(root, 'server.js'), 'utf8').matchAll(/socket\.on\('([a-z:]+)'/g)].map((m) => m[1]).filter((ev) => !['disconnect', 'room:leave'].includes(ev));
  assert.ok(events.length > 25, 'every message the server knows');
  const noText = { toString: 1, valueOf: 1 }; // can't be turned into a text
  for (const ev of events) {
    c.sock.emit(ev, null);
    c.sock.emit(ev, null, 'not a function');
    c.sock.emit(ev, { text: noText, id: noText, key: noText, name: noText, code: noText, emoji: noText, index: noText, songs: [null], keys: [null], playlists: [null] }, () => {});
  }
  await sleep(300);
  assert.equal(server.exitCode, null, serverLog.slice(-600));
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/`)).status, 200);
  c.sock.close();
});

const WAV = (n) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE', 'latin1'), Buffer.alloc(100, n)]);
const upload = (title, n, store) => ({ clip: store.save(WAV(n), 'wav'), cover: null, title, artist: 'Someone', album: null, folder: null });
const keyFor = (x) => crypto.createHash('sha256').update(x).digest('base64url');

await test('the project’s old saves are added to the shared ones: once, nothing lost, the old folder untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'earworm-saves-'));
  const [from, to] = [path.join(dir, 'old'), path.join(dir, 'shared')];
  const [oldClips, clips] = [createLocalStore(path.join(from, 'local')), createLocalStore(path.join(to, 'local'))];
  // The source version knows three players, the exe one: each has its own host key.
  const old = createRememberStore(path.join(from, 'remembered.json'));
  for (const n of ['a', 'b', 'c']) old.set(old.idOf(keyFor(n)), 'name', n);
  old.set(old.idOf(keyFor('a')), 'local', [upload('Old song', 1, oldClips)]);
  old.flush();
  const exe = createRememberStore(path.join(to, 'remembered.json'));
  const login = { accessToken: 'x', refreshToken: 'secret', scope: '', expiresAt: 1 };
  exe.remember(keyFor('z'), login, { name: 'Zoe' });
  exe.set(exe.idOf(keyFor('z')), 'local', [upload('Exe song', 2, clips)]);
  exe.flush();
  fs.writeFileSync(path.join(from, 'heard.json'), JSON.stringify({ songs: [['first', 2], ['both', 1]] }));
  fs.writeFileSync(path.join(to, 'heard.json'), JSON.stringify({ songs: [['both', 1], ['last', 1]] }));
  fs.utimesSync(path.join(from, 'heard.json'), 1, 1);
  const before = fs.readFileSync(path.join(from, 'remembered.json'), 'utf8');

  assert.equal(bringSaves(from, to), true);
  const now = createRememberStore(path.join(to, 'remembered.json'));
  assert.equal(now.hostId, old.hostId, 'the host key that recognises more players');
  assert.equal(now.find(keyFor('a')).local[0].title, 'Old song', 'recognised as before');
  assert.equal(now.uploadsOf('Zoe').songs[0].title, 'Exe song', 'the others: by name');
  assert.ok(!fs.readFileSync(path.join(to, 'remembered.json'), 'utf8').includes('secret'), 'a login nobody can use again isn’t kept');
  for (const id of now.mediaInUse()) assert.ok(clips.has(id, 'wav'), 'every clip came along');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(to, 'heard.json'), 'utf8')).songs, [['first', 2], ['both', 2], ['last', 1]]);
  assert.equal(fs.readFileSync(path.join(from, 'remembered.json'), 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(from, 'local')).length, 1, 'the old folder still has its clips');

  now.forget(now.idOf(keyFor('b')));
  now.flush();
  assert.equal(bringSaves(from, to), false, 'once: someone forgotten since doesn’t come back');
  assert.equal(createRememberStore(path.join(to, 'remembered.json')).find(keyFor('b')), null);
  assert.equal(bringSaves(path.join(dir, 'nowhere'), to), false);
  // Nothing in the shared folder yet, or an unreadable file: the good one is used.
  assert.equal(mergeRemembered(null, { privateKey: 'k', people: { x: { name: 'x' } } }).people.x.name, 'x');
  assert.deepEqual(mergeHeard(null, null), { songs: [], owed: [] });
  fs.rmSync(dir, { recursive: true, force: true });
});

await test('old clips no player has are deleted; those in use or recent stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'earworm-clean-'));
  const store = createLocalStore(dir);
  const [used, unused, recent, again] = [3, 4, 5, 6].map((n) => store.save(WAV(n), 'wav'));
  const long = (Date.now() - 91 * 86_400_000) / 1000;
  for (const id of [used, unused, again]) fs.utimesSync(store.pathOf(id, 'wav'), long, long);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not ours');
  store.save(WAV(6), 'wav'); // uploaded again today
  assert.equal(store.cleanUp(new Set([used])), 1);
  assert.deepEqual([used, unused, recent, again].map((id) => store.has(id, 'wav')), [true, false, true, true]);
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')), 'only clips and covers');
  assert.equal(createLocalStore(path.join(dir, 'nowhere')).cleanUp(new Set()), 0);
  const file = path.join(dir, 'broken.json');
  fs.writeFileSync(file, '{ half a fi');
  assert.equal(createRememberStore(file).readable, false, 'an unreadable players’ file: nothing may be deleted');
  fs.rmSync(dir, { recursive: true, force: true });
});

await test('bring back my songs: by name, on a browser that isn’t recognised', async () => {
  const wav = async (c, n) => (await (await fetch(`http://127.0.0.1:${PORT}/api/local/file`, { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'audio/wav' }, body: WAV(n) })).json()).id;
  const known = async (c, key) => fetch(`http://127.0.0.1:${PORT}/api/remember`, { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
  const song = (title, clip) => ({ title, artist: 'Someone', clip });
  const [first, second, other] = [await client(), await client(), await client()];
  await known(first, keyFor('first browser'));
  await emit(first, 'room:create', { name: 'Milo' });
  assert.deepEqual(await emit(first, 'local:saved'), { ok: true, count: 0, lastUsed: null }, 'nothing yet');
  await emit(first, 'local:add', { songs: [song('One', await wav(first, 11)), song('Two', await wav(first, 12))] });
  assert.equal((await emit(first, 'local:saved')).count, 0, 'their own songs aren’t offered to them');

  await known(second, keyFor('private window')); // the same person, not recognised
  await emit(second, 'room:create', { name: ' milo ' });
  await emit(second, 'local:add', { songs: [song('Two', await wav(second, 13))] }); // one of them added by hand, from another file
  const offer = await emit(second, 'local:saved');
  assert.equal(offer.count, 1, 'only what’s missing');
  assert.ok(Date.now() - offer.lastUsed < 60_000);
  assert.deepEqual(await emit(second, 'local:bring'), { ok: true, added: 1, total: 2 });
  assert.equal((await emit(second, 'local:saved')).count, 0);
  const me = (await until(second, (st) => st.players[0].local?.count === 2)).players[0];
  assert.deepEqual(me.local.songs.map((x) => x.title).sort(), ['One', 'Two']);

  await emit(other, 'room:create', { name: 'Someone else' });
  assert.equal((await emit(other, 'local:saved')).count, 0, 'another name: nothing');
  for (const c of [first, second, other]) c.sock.close();
});

await test('the backup link: visitors reach the game, and nobody can pass for the host through it', async () => {
  const { WebSocketServer } = await import('ws');
  const { openBackupLink, visitorHeaders } = await import('../lib/backuplink.js');
  const h = visitorHeaders({ Host: '127.0.0.1', 'X-Forwarded-For': '', Cookie: 'sid=1', Connection: 'upgrade' }, 'abc.tunnelmole.net');
  assert.deepEqual(h, { cookie: 'sid=1', host: 'abc.tunnelmole.net', 'x-forwarded-for': 'visitor' });
  // A stand-in for the service: gives an address, sends requests, gets the answers.
  const service = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const answers = new Map();
  let line = null;
  service.on('connection', (ws) => {
    line = ws;
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'initialise') ws.send(JSON.stringify({ type: 'hostnameAssigned', hostname: 'abc-ip-1-2-3-4.tunnelmole.net' }));
      if (m.type === 'forwardedResponse') answers.get(m.requestId)?.(m);
    });
  });
  await new Promise((r) => service.on('listening', r));
  let closed = 0;
  const link = await openBackupLink(PORT, () => closed++, { service: `ws://127.0.0.1:${service.address().port}` });
  assert.equal(link.url, 'https://abc-ip-1-2-3-4.tunnelmole.net');
  let n = 0;
  const visit = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve) => {
    const requestId = String(++n);
    answers.set(requestId, (m) => resolve({ status: m.statusCode, headers: m.headers, body: Buffer.from(m.body, 'base64') }));
    line.send(JSON.stringify({ type: 'forwardedRequest', requestId, url, method, headers, body: Buffer.from(body).toString('base64') }));
  });
  const page = await visit('/', { 'accept-encoding': 'br' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-encoding'], 'br', 'passed on as it is, compressed');
  for (const headers of [{ host: '127.0.0.1' }, { host: `127.0.0.1:${PORT}`, 'x-forwarded-for': '' }, {}]) {
    const r = await visit('/api/setup', { ...headers, 'content-type': 'application/json' }, 'POST', '{"clientId":"0123456789abcdef0123456789abcdef"}');
    assert.equal(r.status, 403, `${JSON.stringify(headers)}: only the host's computer changes the setup`);
  }
  assert.equal((await visit('http://127.0.0.1:1/elsewhere')).status, 200, 'only ever the game, never another address');
  line.close();
  await sleep(100);
  assert.equal(closed, 1, 'said once when the link stops');
  service.close();
  await assert.rejects(openBackupLink(PORT, null, { service: 'ws://127.0.0.1:9', wait: 3000 }), /can’t be reached/);
});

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

await test('songs from files over HTTP: upload in a room only, served with ranges, played in a game', async () => {
  const base = `http://127.0.0.1:${PORT}`;
  const host = await client();
  const up = (body, type, c = host) => fetch(`${base}/api/local/file`, { method: 'POST', headers: { cookie: c.cookie, 'Content-Type': type }, body });
  assert.equal((await up(wavBytes(), 'audio/wav')).status, 403, 'not in a room yet');
  await emit(host, 'room:create', { name: 'Filer' });
  const bad = await up(Buffer.from('<html>nope</html> padding padding padding padding'), 'audio/wav');
  assert.equal(bad.status, 400);
  assert.equal((await up(wavBytes(), 'text/html')).status, 400);
  const big = await up(Buffer.concat([wavBytes(), Buffer.alloc(5 * 1024 * 1024)]), 'audio/wav');
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /too big/);
  const songs = [];
  for (let i = 0; i < 3; i++) {
    const clip = (await (await up(wavBytes(1000 + i, i), 'audio/wav')).json()).id;
    const cover = (await (await up(jpgBytes(100 + i), 'image/jpeg')).json()).id;
    songs.push({ clip, cover, title: `File Song ${i}`, artist: `File Band ${i}` });
  }
  const media = await fetch(`${base}/media/${songs[0].clip}.wav`, { headers: { range: 'bytes=0-9' } });
  assert.equal(media.status, 206, 'seekable');
  assert.equal(media.headers.get('content-type'), 'audio/wav');
  assert.equal((await media.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(`${base}/media/${songs[0].cover}.jpg`)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(`${base}/media/${'0'.repeat(32)}.wav`)).status, 404);
  assert.equal((await fetch(`${base}/media/..%2Fserver.js`)).status, 404);
  const fake = await emit(host, 'local:add', { songs: [{ clip: 'b'.repeat(32), title: 'Never uploaded' }] });
  assert.equal(fake.ok, false, 'only clips that were uploaded');
  for (const song of songs) assert.equal((await emit(host, 'local:add', { songs: [song] })).ok, true);
  const st = await until(host, (s) => s.players[0].local?.count === 3);
  assert.equal(st.players[0].local.songs[0].image, `/media/${songs[0].cover}.jpg`);
  host.sock.emit('settings:set', { rounds: 2 });
  await until(host, (s) => s.settings.rounds === 2);
  host.sock.emit('game:start');
  const q = await until(host, (s) => s.game?.phase === 'question', 45000);
  assert.match(q.game.audio, /^\/media\/[a-f0-9]{32}\.wav$/);
  assert.ok(q.game.choices.some((c) => /^File Song/.test(c.title)), 'the song is among the choices');
  host.sock.disconnect();
});

await test('a list’s songs: only from inside a room, checked, each marked if left out', async () => {
  const base = `http://127.0.0.1:${PORT}`;
  const c = await client();
  const get = (q) => fetch(`${base}/api/list-songs?${q}`, { headers: { cookie: c.cookie } });
  assert.equal((await get('source=pasted')).status, 403, 'not in a room');
  await emit(c, 'room:create', { name: 'Picky' });
  assert.equal((await get('source=spotify&id=liked')).status, 401, 'Spotify lists need the login');
  assert.equal((await get('source=deezer&kind=user&id=5')).status, 400);
  assert.equal((await get('source=deezer&kind=playlist&id=..%2F..')).status, 400);
  assert.equal((await get('source=nope')).status, 400);
  assert.deepEqual(await (await get('source=pasted')).json(), { songs: [], next: null, total: 0 });
  c.sock.emit('song:exclude', { key: 'some song|someone', out: true });
  const st = await until(c, (s) => s.players[0].excludedCount === 1);
  assert.equal(st.players[0].excludedCount, 1);
  c.sock.emit('song:exclude-many', { keys: ['a|b', 'c|d', 'e|f'], out: true });
  await until(c, (s) => s.players[0].excludedCount === 4);
  c.sock.emit('song:exclude-many', { keys: ['a|b'], out: false });
  await until(c, (s) => s.players[0].excludedCount === 3);
  c.sock.emit('song:keep', { key: 'a|b', on: true }); // 🔁: no error, and the game goes on
  c.sock.emit('song:include-all');
  await until(c, (s) => s.players[0].excludedCount === 0);
  c.sock.disconnect();
});

await test('pages are sent compressed, unchanged ones as a 304, and whole without compression', async () => {
  const get = (p, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p, headers }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
  const source = fs.readFileSync(path.join(root, 'public', 'app.js'));
  const br = await get('/app.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers['content-type'], /javascript/);
  assert.ok(br.body.length < source.length / 3);
  assert.ok(zlib.brotliDecompressSync(br.body).equals(source), 'the same file once opened');
  const gz = await get('/style.css', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(zlib.gunzipSync(gz.body).equals(fs.readFileSync(path.join(root, 'public', 'style.css'))));
  assert.equal((await get('/app.js', { 'accept-encoding': 'br', 'if-none-match': br.headers.etag })).status, 304);
  const plain = await get('/app.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.ok(plain.body.equals(source));
  assert.match((await get('/', { 'accept-encoding': 'br' })).headers['content-type'], /html/);
  assert.equal((await get('/nope.js', { 'accept-encoding': 'br' })).status, 404);
  assert.equal((await get('/..%2Fserver.js', { 'accept-encoding': 'br' })).status, 404, 'nothing outside the public folder');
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
  assert.ok(runRelay(`?code=C0DE&state=${st('https://abc-ip-1-2-3-4.tunnelmole.net')}`).replaced, 'backup links too');
  for (const bad of ['https://evil.example.com', 'https://tunnelmole.net.evil.io', 'https://a.b.tunnelmole.net', 'https://trycloudflare.com.evil.io', 'javascript:alert(1)', 'http://10.0.0.5:3000']) {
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
  again.set(id, 'translate', false);
  assert.equal(again.find(k).translate, false, 'the Japanese names switch comes back too');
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
fs.rmSync(process.env.EARWORM_LOCAL_DIR, { recursive: true, force: true });
fs.rmSync(process.env.EARWORM_SAVE_DIR, { recursive: true, force: true });
console.log(failures ? `\n${failures} test(s) failed` : '\nall tests passed');
if (failures) console.log(serverLog);
process.exit(failures ? 1 : 0);
