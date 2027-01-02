// One-click host: whoever runs this becomes the game server.
//   1. installs dependencies on the first run
//   2. asks: 1 = local link (only this computer), 2 = public link for friends anywhere
//   3. for a public link, opens a free Cloudflare quick tunnel
//      (downloads Cloudflare's `cloudflared` the first time if it isn't installed)
//   4. starts the game server and opens it in your browser at http://127.0.0.1
//      (Spotify setup, if not done yet, happens there, once)
//
// Usage:  node scripts/launch.js            asks (1 local / 2 public); public when nobody can answer
//         node scripts/launch.js --local    only this computer (http://127.0.0.1:3000), no question
//         node scripts/launch.js --public   public link for friends anywhere, no question
//         node scripts/launch.js --backup   the backup public link straight away (lib/backuplink.js)
// Earworm.exe is this same script, bundled with the server and the game's pages.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { APP_DIR, DATA_DIR, IS_EXE } from '../lib/paths.js';
// lib/backuplink.js is loaded when needed: on the first run, its dependency isn't installed yet here.

const PORT = String(process.env.PORT || 3000);
const NO_OPEN = process.argv.includes('--no-open');
const isWin = process.platform === 'win32';
const children = [];

const say = (msg = '') => console.log(msg);
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const lime = (s) => `\x1b[38;2;212;255;58m${s}\x1b[0m`;

function stopAll(code = 0) {
  for (const c of children) c.kill();
  process.exit(code);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));

/** Something went wrong: in Earworm.exe, keep the window open so the message can be read. */
async function fatal(message) {
  say(`\n${message}`);
  if (IS_EXE && process.stdin.isTTY) {
    say('Press Enter to close.');
    await new Promise((r) => process.stdin.once('data', r));
  }
  stopAll(1);
}

// ---------------------------------------------------------------- 1. dependencies

function ensureDeps() {
  if (IS_EXE) return; // bundled inside the exe
  if (fs.existsSync(path.join(APP_DIR, 'node_modules', 'express')) && fs.existsSync(path.join(APP_DIR, 'node_modules', 'socket.io'))) return;
  say('Installing what the game needs (first run only)…');
  const r = spawnSync('npm install --omit=dev --no-fund --no-audit', { cwd: APP_DIR, stdio: 'inherit', shell: true });
  if (r.status !== 0) {
    say('npm install failed. Check your internet connection and run this again.');
    process.exit(1);
  }
}

function relayConfigured() {
  if (process.env.SPOTIFY_RELAY !== undefined) return !!process.env.SPOTIFY_RELAY;
  try {
    return !!JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).spotifyRelay;
  } catch {
    return false;
  }
}

function clientIdConfigured() {
  if (process.env.SPOTIFY_CLIENT_ID !== undefined) return !!process.env.SPOTIFY_CLIENT_ID;
  try {
    if (/^SPOTIFY_CLIENT_ID=\s*\S+/m.test(fs.readFileSync(path.join(DATA_DIR, '.env'), 'utf8'))) return true;
  } catch { /* no .env */ }
  try {
    return !!JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).spotifyClientId;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 2. tunnel

const TOOLS = path.join(DATA_DIR, '.tools');
const localBin = path.join(TOOLS, isWin ? 'cloudflared.exe' : 'cloudflared');

function hasCommand(cmd) {
  return spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
}

function releaseAsset() {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? '386' : 'amd64';
  if (isWin) return `cloudflared-windows-${arch === 'arm64' ? 'amd64' : arch}.exe`;
  if (process.platform === 'darwin') return `cloudflared-darwin-${arch === 'arm64' ? 'arm64' : 'amd64'}.tgz`;
  return `cloudflared-linux-${arch}`;
}

async function ensureCloudflared() {
  if (hasCommand('cloudflared')) return 'cloudflared';
  if (fs.existsSync(localBin)) return localBin;
  const asset = releaseAsset();
  // Official Cloudflare release (github.com/cloudflare/cloudflared).
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
  say(`Downloading Cloudflare's tunnel tool (first run only, ~20 MB) from ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  fs.mkdirSync(TOOLS, { recursive: true });
  const buf = Buffer.from(await res.arrayBuffer());
  if (asset.endsWith('.tgz')) {
    const tgz = path.join(TOOLS, asset);
    fs.writeFileSync(tgz, buf);
    const r = spawnSync('tar', ['-xzf', tgz, '-C', TOOLS], { stdio: 'inherit' });
    fs.rmSync(tgz, { force: true });
    if (r.status !== 0) throw new Error('could not unpack cloudflared');
  } else {
    fs.writeFileSync(localBin, buf);
  }
  if (!isWin) fs.chmodSync(localBin, 0o755);
  return localBin;
}

function openTunnel(bin) {
  return new Promise((resolve, reject) => {
    const t = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(t);
    let done = false;
    let log = '';
    const onData = (chunk) => {
      if (!done) log += chunk; // to say why, if no link comes
      const url = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (url && !done) {
        done = true;
        resolve(url);
      }
    };
    t.stdout.on('data', onData);
    t.stderr.on('data', onData);
    t.on('error', reject);
    t.on('exit', (code) => {
      if (!done && /status 429|too many requests/i.test(log)) reject(new Error('Cloudflare gives only so many new links in a row, and that limit is reached: wait up to an hour, then start Earworm again'));
      else if (!done) reject(new Error(`cloudflared exited (${code})`));
      else if (!t.replaced) fatal('The public link closed (tunnel stopped). Start Earworm again to get a new one.');
    });
    setTimeout(() => !done && reject(new Error('no public link after 45 s')), 45_000);
  });
}

/**
 * Does this Cloudflare link work yet? Asked before the game server runs: a link that works answers
 * (502: nothing behind it yet), one that doesn't has no address, or gives 530 (unknown tunnel).
 */
async function linkWorks(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (r.status !== 530) return true;
    } catch { /* no address yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** The backup link (another service), or null with a message. */
async function openBackup() {
  try {
    say('Opening the backup link…');
    const { openBackupLink } = await import('../lib/backuplink.js');
    const link = await openBackupLink(PORT, () => fatal('The backup link closed. Start Earworm again to get a new one.'));
    return { url: link.url, online: true, backup: true };
  } catch (e) {
    say(`Couldn’t open the backup link (${e.message}).`);
    return null;
  }
}

/**
 * A public link → { url, online, backup } or null (this computer only). Cloudflare's first. When it
 * refuses, or its link isn't working after a while, the backup is offered, never used by itself:
 * its address contains this computer's internet address.
 */
async function publicLink() {
  if (process.argv.includes('--backup')) return openBackup();
  let url = null;
  try {
    say('Opening a public link…');
    url = await openTunnel(await ensureCloudflared());
    say('Waiting for the public link to come online…');
    if (await linkWorks(url, 40_000)) return { url, online: true };
    say('\nCloudflare’s link doesn’t work yet. It can take several minutes.');
  } catch (e) {
    say(`\nCouldn’t open a public link (${e.message}).`);
  }
  const key = await askKey('What do you want to do?', [
    ['1', url ? 'Keep this link' : 'Play alone', url ? 'and wait until it works' : 'only this computer can open the game'],
    ['2', 'Backup link', 'works now, but the link shows your internet (IP) address to your friends'],
  ], '1');
  const kept = url ? { url, online: false } : null;
  if (key !== '2') return kept;
  const backup = await openBackup();
  if (!backup) return kept;
  for (const c of children.splice(0)) { // Cloudflare's link isn't needed any more
    c.replaced = true;
    c.kill();
  }
  return backup;
}

// ---------------------------------------------------------------- 4. server + browser

const portIsFree = () => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(PORT, () => probe.close(() => resolve(true)));
});

/** The game server runs in this same process (so Earworm.exe is a single program). */
async function startServer(baseUrl) {
  process.env.PORT = PORT;
  process.env.BASE_URL = baseUrl;
  process.env.EARWORM_LAUNCHER = '1'; // the server leaves the startup message to the banner below
  if (await portIsFree()) { // another Earworm running now would write its own saves over them
    try {
      const { bringSaves } = await import('../lib/saves.js');
      if (bringSaves()) say('Your saved players and songs are now shared with Earworm.exe.');
    } catch (e) {
      say(`Couldn’t share the saves with Earworm.exe (${e.message}). Trying again next time.`);
    }
  }
  const { ready } = await import('../server.js');
  await ready; // throws if the port is taken (e.g. Earworm already running)
}

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

/** The public link didn't answer in time: keep trying, and say so in the window once friends can use it. */
async function announceWhenOnline(baseUrl) {
  while (!(await waitFor(`${baseUrl}/api/me`, 1))) await new Promise((r) => setTimeout(r, 10_000));
  say(`\n  The public link works now. Friends join here:    ${lime(bold(baseUrl))}`);
}

function openBrowser(url) {
  if (NO_OPEN) return;
  if (isWin) spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', detached: true }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
}

function copy(text) {
  try {
    if (isWin) spawnSync('clip', { input: text });
    else if (process.platform === 'darwin') spawnSync('pbcopy', { input: text });
    else return false;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 3. which link?

/** 1 = local link, 2 = public link: one key, no Enter. Flags skip the question. */
async function askLink(localUrl) {
  if (process.argv.includes('--local')) return 'local';
  if (process.argv.includes('--public') || process.argv.includes('--backup')) return 'public';
  const key = await askKey('Which link do you want?', [
    ['1', 'Local link', `only this computer (${localUrl})`],
    ['2', 'Public link', 'friends join from anywhere (through Cloudflare)'],
  ], '2');
  return key === '1' ? 'local' : 'public';
}

/** A question answered with one key. `choices`: [key, name, what it means]. Nobody can answer (started by another program): `otherwise`. */
function askKey(question, choices, otherwise) {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) return Promise.resolve(otherwise);
  say(bold(`  ${question}`));
  const width = Math.max(...choices.map(([, name]) => name.length));
  for (const [key, name, meaning] of choices) say(`    ${lime(bold(key))}  ${name.padEnd(width)}   ${meaning}`);
  process.stdout.write(`\n  Press ${choices.map(([key]) => key).join(' or ')}: `);
  return new Promise((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    const onKey = (key) => {
      if (key === '\u0003') stopAll(0); // Ctrl+C (raw mode turns it into a key)
      if (!choices.some(([k]) => k === key)) return; // any other key: keep waiting
      process.stdin.off('data', onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      say(`${key}\n`);
      resolve(key);
    };
    process.stdin.on('data', onKey);
  });
}

// ---------------------------------------------------------------- go

async function main() {
say(lime(bold('\n  ◉ Earworm\n')));
ensureDeps();
const localUrl = `http://127.0.0.1:${PORT}`;
const link = (await askLink(localUrl)) === 'public' ? await publicLink() : null;
const baseUrl = link?.url || localUrl;

try {
  await startServer(baseUrl);
} catch (e) {
  return fatal(e.message);
}
if (!(await waitFor(`http://127.0.0.1:${PORT}/api/me`, 15_000))) {
  await fatal(`The game server didn’t start. Is something else already using port ${PORT}?`);
}
// Can friends open the public link? (Known not to work yet: no need to wait again.)
const online = !link || (link.online && (await waitFor(`${baseUrl}/api/me`, 20_000)));

const shared = baseUrl !== localUrl;
const redirect = `${baseUrl}/callback`;
say('');
say(bold('  Your game is live.'));
say(`    You play here:        ${lime(bold(localUrl))}   (opening in your browser)`);
if (shared && online) {
  say(`    Friends join here:    ${lime(bold(baseUrl))}`);
  if (link.backup) say('    (Backup link: it shows your internet address, so only give it to people you know.)');
}
else if (shared) {
  say(`    ${bold('Friends can’t join yet:')} the public link doesn’t answer (${baseUrl}).`);
  say('    Cloudflare, which makes these links for free, can take several minutes. Keep this window open: it says');
  say('    so when the link works. Don’t start Earworm again: a new link would have to wait from the beginning.');
} else say('    Only this computer can open it (to invite friends, start Earworm again and press 2).');
say('');
if (!clientIdConfigured()) {
  say('  Spotify isn’t connected yet: your browser shows a one-time setup page.');
} else if (shared && relayConfigured()) {
  say('  Spotify login works for everyone through the fixed login page: nothing to change in the dashboard.');
} else if (shared) {
  say(bold('  For friends to log in with Spotify,') + ' this launch’s Redirect URI must be in your Spotify app');
  say(`  (developer.spotify.com/dashboard → your app → Settings):  ${bold(redirect)}${copy(redirect) ? '   (copied)' : ''}`);
  say('  The friends link changes every launch, so add the new one each time. Your own login on this computer always works.');
}
say('');
say(`  Keep this window open while you play. ${IS_EXE ? 'Close it' : 'Press Ctrl+C'} to stop.`);
openBrowser(localUrl);
if (!online) announceWhenOnline(baseUrl);
}

// `Earworm.exe --self-test`: check the parts that are unpacked from the exe, then exit.
async function selfTest() {
  const { prepareAppFiles, KUROMOJI_DICT } = await import('../lib/paths.js');
  prepareAppFiles();
  const { romanizeTitle } = await import('../lib/names.js');
  say(`dictionary: ${KUROMOJI_DICT} (${fs.existsSync(path.join(KUROMOJI_DICT, 'base.dat.gz')) ? 'found' : 'MISSING'})`);
  say(`romaji: ${await romanizeTitle('夜に駆ける')}`);
  process.exit(0);
}

if (process.argv.includes('--self-test')) selfTest().catch((e) => fatal(`Self-test failed: ${e.message}`));
else main().catch((e) => fatal(`Something went wrong: ${e.message}`));
