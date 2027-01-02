// The songs heard in every game hosted on this computer, so a new launch doesn't start with the
// same ones again. A room only knows its own games; this file is what they have in common.
// Kept: each song's key (title + artist) and how many times it was heard, the oldest first; and the
// part of a round still due to each player, by name (see `owed` in lib/blend.js).
import fs from 'node:fs';
import path from 'node:path';

export const HISTORY_MAX = 10_000; // the songs heard longest ago are forgotten first
const OWED_MAX = 200; // players, the last ones to have played

/** Mark a song as heard in a Map key → times: the Map stays in order, the last heard at the end. */
export function markHeard(map, key) {
  const times = (map.get(key) || 0) + 1;
  map.delete(key);
  map.set(key, times);
}

export function createHistory(file) {
  let songs = new Map();
  let owed = new Map();
  const nameKey = (name) => String(name || '').trim().toLowerCase();
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    songs = new Map(saved.songs.filter((x) => Array.isArray(x) && typeof x[0] === 'string' && x[1] > 0));
    owed = new Map((saved.owed || []).filter((x) => Array.isArray(x) && typeof x[0] === 'string' && Number.isFinite(x[1])));
  } catch {
    /* first run */
  }
  const write = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ songs: [...songs], owed: [...owed] })}\n`);
  };
  return {
    /** Everything heard so far: a Map key → times, the last heard at the end. */
    heard: () => new Map(songs),
    /** Songs that count as never heard again (see Room.mixAgain). */
    forget(keys) {
      const before = songs.size;
      for (const key of keys) songs.delete(key);
      if (songs.size === before) return;
      try {
        write();
      } catch (e) {
        console.error(`[history] couldn’t save the songs heard: ${e.message}`);
      }
    },
    /** The part of a round still due to a player of this name, from other rooms and other days. */
    owedTo: (name) => owed.get(nameKey(name)) || 0,
    /** After a game's songs are shared out: [[name, due]]. */
    setOwed(pairs) {
      for (const [name, due] of pairs) {
        owed.delete(nameKey(name));
        owed.set(nameKey(name), due);
      }
      while (owed.size > OWED_MAX) owed.delete(owed.keys().next().value);
      try {
        write();
      } catch (e) {
        console.error(`[history] couldn’t save whose turn it is: ${e.message}`);
      }
    },
    /** A song is playing now. Written at once: the game is often closed by closing its window. */
    add(key) {
      if (!key) return;
      markHeard(songs, key);
      while (songs.size > HISTORY_MAX) songs.delete(songs.keys().next().value);
      try {
        write();
      } catch (e) {
        console.error(`[history] couldn’t save the songs heard: ${e.message}`);
      }
    },
  };
}
