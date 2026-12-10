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
// Earworm.exe is this same script, bundled with the server and the game's pages.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR, DATA_DIR, IS_EXE } from '../lib/paths.js';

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
    const onData = (chunk) => {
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
      if (!done) reject(new Error(`cloudflared exited (${code})`));
      else fatal('The public link closed (tunnel stopped). Start Earworm again to get a new one.');
    });
    setTimeout(() => !done && reject(new Error('no public link after 45 s')), 45_000);
  });
}

// ---------------------------------------------------------------- 4. server + browser

/** The game server runs in this same process (so Earworm.exe is a single program). */
async function startServer(baseUrl) {
  process.env.PORT = PORT;
  process.env.BASE_URL = baseUrl;
  process.env.EARWORM_LAUNCHER = '1'; // the server leaves the startup message to the banner below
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
function askLink(localUrl) {
  if (process.argv.includes('--local')) return Promise.resolve('local');
  if (process.argv.includes('--public')) return Promise.resolve('public');
  if (!process.stdin.isTTY || !process.stdin.setRawMode) return Promise.resolve('public'); // started by another program: as before
  say(bold('  Which link do you want?'));
  say(`    ${lime(bold('1'))}  Local link    only this computer (${localUrl})`);
  say(`    ${lime(bold('2'))}  Public link   friends join from anywhere (through Cloudflare)`);
  process.stdout.write('\n  Press 1 or 2: ');
  return new Promise((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    const onKey = (key) => {
      if (key === '\u0003') stopAll(0); // Ctrl+C (raw mode turns it into a key)
      const choice = key === '1' ? 'local' : key === '2' ? 'public' : null;
      if (!choice) return; // any other key: keep waiting
      process.stdin.off('data', onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      say(`${key}\n`);
      resolve(choice);
    };
    process.stdin.on('data', onKey);
  });
}

// ---------------------------------------------------------------- go

async function main() {
say(lime(bold('\n  ◉ Earworm\n')));
ensureDeps();
const localUrl = `http://127.0.0.1:${PORT}`;
let baseUrl = localUrl;
if ((await askLink(localUrl)) === 'public') {
  try {
    say('Opening a public link…');
    baseUrl = await openTunnel(await ensureCloudflared());
  } catch (e) {
    say(`Couldn’t open a public link (${e.message}). Starting on this computer only.`);
  }
}

try {
  await startServer(baseUrl);
} catch (e) {
  return fatal(e.message);
}
if (!(await waitFor(`http://127.0.0.1:${PORT}/api/me`, 15_000))) {
  await fatal(`The game server didn’t start. Is something else already using port ${PORT}?`);
}
if (baseUrl.startsWith('https://')) {
  say('Waiting for the public link to come online…');
  if (!(await waitFor(`${baseUrl}/api/me`, 40_000))) say('The link is slow to come up; it usually works within a minute.');
}

const shared = baseUrl !== localUrl;
const redirect = `${baseUrl}/callback`;
say('');
say(bold('  Your game is live.'));
say(`    You play here:        ${lime(bold(localUrl))}   (opening in your browser)`);
if (shared) say(`    Friends join here:    ${lime(bold(baseUrl))}`);
else say('    Only this computer can open it (to invite friends, start Earworm again and press 2).');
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
