// One-click host: whoever runs this becomes the game server.
//   1. installs dependencies on the first run
//   2. opens a public https link for friends through a free Cloudflare quick tunnel
//      (downloads Cloudflare's `cloudflared` the first time if it isn't installed)
//   3. starts the game server and opens it in your browser at http://127.0.0.1
//      (Spotify setup, if not done yet, happens there, once)
//
// Usage:  node scripts/launch.js           public link for friends anywhere
//         node scripts/launch.js --local   only this computer (http://127.0.0.1:3000)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = String(process.env.PORT || 3000);
const LOCAL = process.argv.includes('--local');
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

// ---------------------------------------------------------------- 1. dependencies

function ensureDeps() {
  if (fs.existsSync(path.join(root, 'node_modules', 'express')) && fs.existsSync(path.join(root, 'node_modules', 'socket.io'))) return;
  say('Installing what the game needs (first run only)…');
  const r = spawnSync('npm install --omit=dev --no-fund --no-audit', { cwd: root, stdio: 'inherit', shell: true });
  if (r.status !== 0) {
    say('npm install failed. Check your internet connection and run this again.');
    process.exit(1);
  }
}

function clientIdConfigured() {
  if (process.env.SPOTIFY_CLIENT_ID !== undefined) return !!process.env.SPOTIFY_CLIENT_ID;
  try {
    if (/^SPOTIFY_CLIENT_ID=\s*\S+/m.test(fs.readFileSync(path.join(root, '.env'), 'utf8'))) return true;
  } catch { /* no .env */ }
  try {
    return !!JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).spotifyClientId;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 2. tunnel

const TOOLS = path.join(root, '.tools');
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
      else {
        say('\nThe public link closed (tunnel stopped). Run the launcher again to get a new one.');
        stopAll(1);
      }
    });
    setTimeout(() => !done && reject(new Error('no public link after 45 s')), 45_000);
  });
}

// ---------------------------------------------------------------- 4. server + browser

function startServer(baseUrl) {
  const s = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT, BASE_URL: baseUrl },
  });
  children.push(s);
  s.stdout.on('data', () => {}); // the banner below replaces the server's own startup lines
  s.on('exit', (code) => {
    say(`\nThe game server stopped (exit ${code}).`);
    stopAll(code ?? 1);
  });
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

// ---------------------------------------------------------------- go

say(lime(bold('\n  ◉ Earworm\n')));
ensureDeps();
const localUrl = `http://127.0.0.1:${PORT}`;
let baseUrl = localUrl;
if (!LOCAL) {
  try {
    say('Opening a public link…');
    baseUrl = await openTunnel(await ensureCloudflared());
  } catch (e) {
    say(`Couldn’t open a public link (${e.message}). Starting on this computer only.`);
  }
}

startServer(baseUrl);
if (!(await waitFor(`http://127.0.0.1:${PORT}/api/me`, 15_000))) {
  say('The game server didn’t start. Is something else already using port ' + PORT + '?');
  stopAll(1);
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
else say('    Only this computer can open it (run without --local to invite friends).');
say('');
if (!clientIdConfigured()) {
  say('  Spotify isn’t connected yet: your browser shows a one-time setup page.');
} else if (shared) {
  say(bold('  For friends to log in with Spotify,') + ' this launch’s Redirect URI must be in your Spotify app');
  say(`  (developer.spotify.com/dashboard → your app → Settings):  ${bold(redirect)}${copy(redirect) ? '   (copied)' : ''}`);
  say('  The friends link changes every launch, so add the new one each time. Your own login on this computer always works.');
}
say('');
say('  Keep this window open while you play. Press Ctrl+C to stop.');
openBrowser(localUrl);
