// npm run build:exe  →  dist/Earworm.exe
// One file to download and double-click: Node's "single executable application" with the
// launcher + server bundled in, and the game's pages and config.json embedded.
// Build on the platform you're targeting (Windows → Earworm.exe).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// EARWORM_DIST: build somewhere else (e.g. while dist/Earworm.exe is running and can't be replaced).
const dist = process.env.EARWORM_DIST ? path.resolve(process.env.EARWORM_DIST) : path.join(root, 'dist');
const isWin = process.platform === 'win32';
const exe = path.join(dist, isWin ? 'Earworm.exe' : 'earworm');
const step = (s) => console.log(`• ${s}`);

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

// 1. The Socket.IO browser script, matching the installed server version.
step('Refreshing the Socket.IO browser script');
fs.mkdirSync(path.join(root, 'public', 'vendor'), { recursive: true });
fs.copyFileSync(path.join(root, 'node_modules', 'socket.io-client', 'dist', 'socket.io.min.js'), path.join(root, 'public', 'vendor', 'socket.io.min.js'));

// 2. Launcher + server + libraries in one CommonJS file.
step('Bundling the code');
await build({
  entryPoints: [path.join(root, 'scripts', 'launch.js')],
  outfile: path.join(dist, 'earworm.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['bufferutil', 'utf-8-validate'], // optional speed-ups of the WebSocket library
  define: { 'import.meta.url': '"file:///earworm"' }, // only used when running from source
  legalComments: 'none',
  logLevel: 'error',
});

// 3. Files embedded in the exe: the game's pages, the Client ID, a build id.
step('Embedding the game files');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const buildId = `${pkg.version}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
fs.writeFileSync(path.join(dist, 'build.txt'), buildId);
const assets = { 'build.txt': path.join(dist, 'build.txt') };
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else assets[path.relative(root, full).split(path.sep).join('/')] = full;
  }
};
walk(path.join(root, 'public'));
if (fs.existsSync(path.join(root, 'config.json'))) assets['config.json'] = path.join(root, 'config.json');
// The Japanese dictionary for romaji titles (unpacked next to the game files: lib/paths.js KUROMOJI_DICT).
const dict = path.join(root, 'node_modules', 'kuromoji', 'dict');
for (const f of fs.readdirSync(dict)) assets[`dict/${f}`] = path.join(dict, f);

const seaConfig = path.join(dist, 'sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: path.join(dist, 'earworm.cjs'),
      output: path.join(dist, 'sea-prep.blob'),
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
      assets,
    },
    null,
    2,
  ),
);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

// 4. A copy of Node with all of that injected.
step(`Writing ${path.relative(root, exe)}`);
fs.copyFileSync(process.execPath, exe);
await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(path.join(dist, 'sea-prep.blob')), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(process.platform === 'darwin' && { machoSegmentName: 'NODE_SEA' }),
});
for (const f of ['earworm.cjs', 'sea-prep.blob', 'sea-config.json', 'build.txt']) fs.rmSync(path.join(dist, f), { force: true });

const mb = (fs.statSync(exe).size / 1024 / 1024).toFixed(0);
console.log(`\nDone: ${path.relative(root, exe)} (${mb} MB, build ${buildId}, ${Object.keys(assets).length} embedded files)`);
