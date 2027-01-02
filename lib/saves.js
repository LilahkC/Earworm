// What this computer keeps from one game night to the next (remembered players, songs heard, clips
// uploaded from files) is in one folder, shared by Earworm.exe and the source version. The source
// version used to keep its own, in the project's .data folder: that one is added to the shared one
// once. Nothing is taken out of it, so the old folder can still be used or deleted by hand.
import fs from 'node:fs';
import path from 'node:path';
import { SAVE_DIR, OLD_SAVE_DIR } from './paths.js';

const MEDIA = /^[a-f0-9]{32}\.(wav|jpg)$/;
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
/** All or nothing: a computer turned off meanwhile leaves the old file, not half of the new one. */
const writeJson = (file, data) => {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
};

/**
 * Two files of remembered players → one. Players are found by a key made for one host id, so only
 * one of the two hosts can still recognise its players: the one that knows more of them. The
 * others stay under their name, for "Bring back my songs"; their Spotify login could never be
 * found again, so it isn't kept.
 */
export function mergeRemembered(a, b) {
  if (!a?.privateKey || !b?.privateKey) return a?.privateKey ? a : b;
  const size = (x) => Object.keys(x.people || {}).length;
  const [main, other] = size(b) > size(a) ? [b, a] : [a, b];
  const people = { ...main.people };
  for (const [id, { auth, profile, ...rec }] of Object.entries(other.people || {})) {
    const name = rec.name || profile?.name;
    if (main.privateKey === other.privateKey) people[id] ||= { ...rec, ...(auth && { auth, profile }) };
    else if (rec.local?.length && name) people[id] ||= { ...rec, name };
  }
  return { ...main, people };
}

/** Songs heard, the oldest first: those of the file written longest ago, then the other's. */
export function mergeHeard(older, newer) {
  const songs = new Map(older?.songs || []);
  for (const [key, times] of newer?.songs || []) {
    const before = songs.get(key) || 0;
    songs.delete(key);
    songs.set(key, before + times);
  }
  return { songs: [...songs], owed: newer?.owed || older?.owed || [] };
}

/** Add the saves in `from` to those in `to`, the first time only. → was there something to add? */
export function bringSaves(from = OLD_SAVE_DIR, to = SAVE_DIR) {
  if (!from || !fs.existsSync(from) || path.resolve(from) === path.resolve(to)) return false;
  const doneFile = path.join(to, 'brought.json');
  const done = readJson(doneFile) || [];
  if (done.includes(path.resolve(from))) return false;
  fs.mkdirSync(path.join(to, 'local'), { recursive: true });

  // Clips and covers first: the players' songs point to them. Linked when possible: no space used twice.
  const clips = path.join(from, 'local');
  for (const name of fs.existsSync(clips) ? fs.readdirSync(clips) : []) {
    const target = path.join(to, 'local', name);
    if (!MEDIA.test(name) || fs.existsSync(target)) continue; // named by their content: same name, same clip
    try {
      fs.linkSync(path.join(clips, name), target);
    } catch {
      fs.copyFileSync(path.join(clips, name), target); // another disk
    }
  }

  const [oldHeard, heard] = [path.join(from, 'heard.json'), path.join(to, 'heard.json')];
  if (fs.existsSync(oldHeard)) {
    const [x, y] = [readJson(oldHeard), readJson(heard)];
    const oldFirst = !y || fs.statSync(oldHeard).mtimeMs <= fs.statSync(heard).mtimeMs;
    writeJson(heard, oldFirst ? mergeHeard(x, y) : mergeHeard(y, x));
  }
  const players = mergeRemembered(readJson(path.join(to, 'remembered.json')), readJson(path.join(from, 'remembered.json')));
  if (players) writeJson(path.join(to, 'remembered.json'), players);
  writeJson(doneFile, [...done, path.resolve(from)]);
  return true;
}
