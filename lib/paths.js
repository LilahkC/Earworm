// Where things live.
//  - From the source folder (git clone / Start Earworm.cmd): everything is in the project folder.
//  - As Earworm.exe: the game's files are embedded in the exe and unpacked once into
//    %LOCALAPPDATA%\Earworm\app\<build>; settings, the name memory and the tunnel tool live in
//    %LOCALAPPDATA%\Earworm, so they survive updates of the exe.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sea from 'node:sea';

export const IS_EXE = sea.isSea?.() ?? false;

const sourceRoot = () => path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const exeData = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'Earworm');

/** Writable: config.json (Spotify Client ID), .data (artists' names in English), .tools (tunnel tool), .env */
export const DATA_DIR = IS_EXE ? exeData() : sourceRoot();

/** Writable: what's kept between game nights (players, uploaded clips, songs heard), the same for the exe and the source version. See lib/saves.js. */
export const SAVE_DIR = process.env.EARWORM_SAVE_DIR || path.join(exeData(), '.data');
/** Where the source version kept them before. */
export const OLD_SAVE_DIR = IS_EXE ? null : path.join(sourceRoot(), '.data');

const BUILD = IS_EXE ? sea.getAsset('build.txt', 'utf8').trim() : 'source';
/** Read-only game files: public/, default config.json */
export const APP_DIR = IS_EXE ? path.join(DATA_DIR, 'app', BUILD) : sourceRoot();

/** The Japanese dictionary used to write Japanese titles in Latin letters (romaji). */
export const KUROMOJI_DICT = IS_EXE ? path.join(APP_DIR, 'dict') : path.join(sourceRoot(), 'node_modules', 'kuromoji', 'dict');

/** As the exe: unpack the embedded game files (once per build). */
export function prepareAppFiles() {
  if (!IS_EXE) return;
  const done = path.join(APP_DIR, '.complete');
  if (fs.existsSync(done)) return;
  for (const key of sea.getAssetKeys()) {
    const file = path.join(APP_DIR, ...key.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(sea.getAsset(key)));
  }
  // The Client ID that ships with the exe, unless this computer already has its own.
  const userConfig = path.join(DATA_DIR, 'config.json');
  if (!fs.existsSync(userConfig) && fs.existsSync(path.join(APP_DIR, 'config.json'))) {
    fs.copyFileSync(path.join(APP_DIR, 'config.json'), userConfig);
  }
  fs.writeFileSync(done, BUILD);
}
