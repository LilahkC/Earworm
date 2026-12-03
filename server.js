import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { Server } from 'socket.io';
import { createPkce, authorizeUrl, exchangeCode, SpotifyClient, hasStreaming } from './lib/spotify.js';
import { Room } from './lib/room.js';
import { chartTracks } from './lib/deezer.js';
import { uid, roomCode, cleanName } from './lib/util.js';

import { APP_DIR, DATA_DIR, prepareAppFiles } from './lib/paths.js';

prepareAppFiles(); // as Earworm.exe: unpack the game files (once)
try {
  process.loadEnvFile(path.join(DATA_DIR, '.env'));
} catch {
  /* no .env file: rely on real environment variables */
}

const PORT = Number(process.env.PORT || 3000);
const LOCAL_URL = `http://127.0.0.1:${PORT}`;
// The address friends use. RENDER_EXTERNAL_URL is set automatically when deployed on Render;
// the launcher sets BASE_URL to its tunnel link.
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || LOCAL_URL).replace(/\/$/, '');
// Spotify Client ID: committed in config.json (not a secret: it appears in every login link),
// set from the host's setup page. A SPOTIFY_CLIENT_ID environment variable overrides it.
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}
let CLIENT_ID = process.env.SPOTIFY_CLIENT_ID !== undefined ? process.env.SPOTIFY_CLIENT_ID : readConfig().spotifyClientId || '';
// Fixed Spotify login page (docs/callback on GitHub Pages) that forwards to whichever address
// this game has right now. SPOTIFY_RELAY overrides it; an empty value turns the relay off.
const RELAY = (process.env.SPOTIFY_RELAY !== undefined ? process.env.SPOTIFY_RELAY : readConfig().spotifyRelay || '').trim();
const SECURE = BASE_URL.startsWith('https://');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const LOGOUT_AFTER_LEAVING_MS = 2 * 60 * 1000;

// ---------- who is the host? ----------
// The host plays on this computer at http://127.0.0.1. Friends come through the tunnel, which
// also connects from 127.0.0.1 but carries the public host name and Cloudflare/proxy headers.
function isHostRequest(req) {
  const hostname = String(req.headers.host || '').replace(/:\d+$/, '');
  const addr = req.socket?.remoteAddress || '';
  return (
    ['127.0.0.1', 'localhost', '[::1]'].includes(hostname) &&
    /^(::1|127\.|::ffff:127\.)/.test(addr) &&
    !req.headers['cf-connecting-ip'] &&
    !req.headers['x-forwarded-for']
  );
}
// Spotify sends people back to the address they logged in from.
const redirectFor = (req) => `${isHostRequest(req) ? LOCAL_URL : BASE_URL}/callback`;

// ---------- sessions ----------
// In memory only, with a browser-session cookie: nothing about a Spotify login is remembered.
// A login lasts while you're on the site; leave for a couple of minutes (or close the
// browser, or restart the server) and you log in to Spotify again next time.

const sessions = new Map(); // sid -> session
const sessionsByPlayer = new Map(); // playerId -> session

function getSession(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = { sid, playerId: uid(9), name: '', spotify: null, profile: null, oauth: null, roomCode: null, sockets: 0, logoutTimer: null };
    sessions.set(sid, s);
    sessionsByPlayer.set(s.playerId, s);
  }
  return s;
}

function logOut(s) {
  s.spotify = null;
  s.profile = null;
  s.name = '';
  refreshPlayerInRooms(s);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const validSid = (sid) => typeof sid === 'string' && /^[\w-]{24,64}$/.test(sid);

// ---------- rooms ----------

const rooms = new Map();
// The browser script is shipped in public/vendor (so it also works inside Earworm.exe).
const io = new Server({ serveClient: false });

const spotifyFor = (playerId) => {
  const s = sessionsByPlayer.get(playerId);
  return s?.spotify && CLIENT_ID ? new SpotifyClient(s.spotify, CLIENT_ID) : null;
};

function createRoom() {
  const code = roomCode(new Set(rooms.keys()));
  const room = new Room(code, { emit: (sid, ev, data) => io.to(sid).emit(ev, data), spotifyFor });
  rooms.set(code, room);
  return room;
}

// Drop rooms that have had nobody connected for 10 minutes.
setInterval(() => {
  for (const [code, room] of rooms) {
    if (room.emptySince && Date.now() - room.emptySince > 10 * 60 * 1000) {
      room.destroy();
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

const playerInfo = (s) => ({
  id: s.playerId,
  name: s.name || s.profile?.name || 'Player',
  avatar: s.profile?.image || null,
  spotify: !!s.spotify,
});

function refreshPlayerInRooms(s) {
  const room = s.roomCode && rooms.get(s.roomCode);
  if (room) room.updatePlayer(s.playerId, { name: playerInfo(s).name, avatar: playerInfo(s).avatar, spotify: !!s.spotify });
}

// ---------- http ----------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // behind Render / a tunnel: trust X-Forwarded-* from the first hop
app.use(express.json({ limit: '20kb' }));

app.use((req, res, next) => {
  let sid = parseCookies(req.headers.cookie).sid;
  if (!validSid(sid)) {
    sid = uid(24);
    // No Max-Age: a browser-session cookie, gone when the browser closes.
    res.append('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax${SECURE && !isHostRequest(req) ? '; Secure' : ''}`);
  }
  req.session = getSession(sid);
  next();
});

const safeReturn = (p) => (typeof p === 'string' && /^\/(r\/[A-Za-z]{4})?$/.test(p) ? p : '/');

app.get('/login', (req, res) => {
  if (!CLIENT_ID) return res.redirect('/?spotify_error=' + encodeURIComponent('Spotify isn’t set up on this game yet.'));
  // The host must use 127.0.0.1 (the address registered with Spotify), not "localhost".
  if (/^localhost(:\d+)?$/.test(req.headers.host || '')) return res.redirect(LOCAL_URL + req.originalUrl);
  const { verifier, challenge } = createPkce();
  // With the relay, Spotify always returns to the same registered page, which forwards to the
  // game address carried in `state` (so a new tunnel link needs no change in the dashboard).
  const gameOrigin = isHostRequest(req) ? LOCAL_URL : BASE_URL;
  const state = RELAY ? `${uid(16)}~${Buffer.from(gameOrigin).toString('base64url')}` : uid(16);
  const redirectUri = RELAY || redirectFor(req);
  req.session.oauth = { verifier, state, redirectUri, returnTo: safeReturn(req.query.return) };
  res.redirect(authorizeUrl({ clientId: CLIENT_ID, redirectUri, state, challenge }));
});

app.get('/callback', async (req, res) => {
  const s = req.session;
  const oauth = s.oauth;
  s.oauth = null;
  const back = oauth?.returnTo || '/';
  const fail = (msg) => res.redirect(`${back}?spotify_error=${encodeURIComponent(msg)}`);
  if (req.query.error) return fail(req.query.error === 'access_denied' ? 'You cancelled the Spotify login.' : String(req.query.error));
  if (!oauth || req.query.state !== oauth.state) return fail('Login expired, please try again.');
  try {
    const tokens = await exchangeCode({ clientId: CLIENT_ID, redirectUri: oauth.redirectUri, code: String(req.query.code), verifier: oauth.verifier });
    s.spotify = tokens;
    const me = await new SpotifyClient(s.spotify, CLIENT_ID).me();
    s.profile = { id: me.id, name: me.display_name || me.id, image: me.images?.[0]?.url || null, product: me.product || null };
    s.name = cleanName(s.profile.name);
    refreshPlayerInRooms(s);
    res.redirect(back);
  } catch (e) {
    s.spotify = null;
    s.profile = null;
    if (/403/.test(e.message)) {
      return fail('Your Spotify account isn’t on this game’s list, so it can’t log in here. Join without Spotify instead and paste your songs in the room.');
    }
    fail(`Spotify login failed: ${e.message}.`);
  }
});

app.post('/api/spotify/logout', (req, res) => {
  logOut(req.session);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const s = req.session;
  const host = isHostRequest(req);
  res.json({
    playerId: s.playerId,
    name: s.name || s.profile?.name || '',
    spotify:
      s.spotify && s.profile
        ? {
            name: s.profile.name,
            image: s.profile.image,
            // full-song playback needs the "streaming" scope and Premium
            streaming: hasStreaming(s.spotify),
            premium: s.profile.product ? s.profile.product === 'premium' : null,
          }
        : null,
    spotifyConfigured: !!CLIENT_ID,
    host, // true on the computer running the game
    ...(host && {
      publicUrl: BASE_URL !== LOCAL_URL ? BASE_URL : null,
      redirectUris: RELAY ? [RELAY] : [...new Set([`${LOCAL_URL}/callback`, `${BASE_URL}/callback`])],
      relay: !!RELAY, // one fixed login address: nothing to change in the dashboard per launch
    }),
  });
});

// One-time Spotify setup, from the host's own computer only.
app.post('/api/setup', (req, res) => {
  if (!isHostRequest(req)) return res.status(403).json({ error: 'Only the computer running the game can change its setup.' });
  const id = String(req.body?.clientId || '').trim();
  if (!/^[0-9a-f]{32}$/i.test(id)) return res.status(400).json({ error: 'A Spotify Client ID is 32 letters and digits. Copy it from your app’s page on developer.spotify.com.' });
  fs.writeFileSync(CONFIG_FILE, `${JSON.stringify({ ...readConfig(), spotifyClientId: id }, null, 2)}\n`);
  CLIENT_ID = id;
  res.json({ ok: true });
});

// Short-lived access token for this browser's Spotify Web Playback SDK player.
app.get('/api/spotify/token', async (req, res) => {
  const s = req.session;
  if (!s.spotify) return res.status(401).json({ error: 'Not connected to Spotify' });
  try {
    const accessToken = await new SpotifyClient(s.spotify, CLIENT_ID).token();
    res.set('Cache-Control', 'no-store').json({ accessToken, expiresAt: s.spotify.expiresAt });
  } catch (e) {
    logOut(s);
    res.status(401).json({ error: e.message });
  }
});

app.get('/api/library', async (req, res) => {
  const s = req.session;
  if (!s.spotify) return res.status(401).json({ error: 'Not connected to Spotify' });
  const client = new SpotifyClient(s.spotify, CLIENT_ID);
  try {
    const [likedTotal, playlists] = await Promise.all([client.likedTotal().catch(() => null), client.playlists()]);
    res.json({ likedTotal, playlists });
  } catch (e) {
    console.error(`[library] ${s.profile?.name || 'someone'}: ${e.message}${e.retryAfter ? ` (Spotify asks to wait ${e.retryAfter} s)` : ''}`);
    if (e.status === 401) logOut(s);
    // 424, not 5xx: the tunnel replaces 5xx answers with its own error page, hiding the reason.
    res.status(e.status === 401 ? 401 : 424).json({ error: e.message, retryAfter: e.retryAfter || null });
  }
});

// Album covers for the home page's cover wall.
app.get('/api/covers', async (req, res) => {
  const tracks = await chartTracks().catch(() => []);
  res.set('Cache-Control', 'public, max-age=600').json([...new Set(tracks.map((t) => t.image).filter(Boolean))].slice(0, 42));
});

app.get('/r/:code', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.use(express.static(PUBLIC_DIR));

// ---------- realtime ----------

const server = http.createServer(app);
io.attach(server);

io.use((socket, next) => {
  const sid = parseCookies(socket.handshake.headers.cookie).sid;
  if (!validSid(sid)) return next(new Error('no-session'));
  socket.data.session = getSession(sid);
  next();
});

io.on('connection', (socket) => {
  const s = socket.data.session;
  let room = null;
  s.sockets++;
  clearTimeout(s.logoutTimer);

  const leaveCurrent = (explicit) => {
    if (!room) return;
    if (explicit) room.remove(s.playerId);
    else room.socketGone(s.playerId, socket.id);
    room = null;
  };

  // Players without a Spotify login join as guests and add songs by copy-paste.
  const enter = (r, name, ack) => {
    if (r.banned.has(s.playerId)) return ack?.({ ok: false, error: 'The host removed you from this room.' });
    const n = cleanName(name);
    if (n) s.name = n;
    if (!s.name) return ack?.({ ok: false, error: 'Pick a name first.' });
    if (room && room !== r) leaveCurrent(true);
    room = r;
    s.roomCode = r.code;
    r.join(playerInfo(s), socket.id);
    ack?.({ ok: true, code: r.code });
  };

  socket.on('room:create', ({ name } = {}, ack) => enter(createRoom(), name, ack));

  socket.on('room:join', ({ code, name } = {}, ack) => {
    const r = rooms.get(String(code || '').toUpperCase());
    if (!r) return ack?.({ ok: false, error: 'That room doesn’t exist (or has closed).' });
    enter(r, name, ack);
  });

  // Lets the host's kick detach this socket from its room.
  socket.data.kickedFrom = (code) => {
    if (room?.code !== code) return;
    room = null;
    s.roomCode = null;
    socket.emit('room:kicked', { code });
  };

  socket.on('player:kick', ({ id } = {}) => {
    if (!room) return;
    const sockets = room.kick(s.playerId, String(id || ''));
    if (!sockets) return; // not the host, or not a player here
    const target = sessionsByPlayer.get(String(id));
    if (target?.roomCode === room.code) target.roomCode = null;
    for (const sid of sockets) io.sockets.sockets.get(sid)?.data.kickedFrom?.(room.code);
  });

  socket.on('room:leave', () => {
    leaveCurrent(true);
    s.roomCode = null;
  });

  socket.on('player:rename', ({ name } = {}) => {
    const n = cleanName(name);
    if (!n) return;
    s.name = n;
    room?.updatePlayer(s.playerId, { name: n });
  });

  socket.on('sources:set', (sources) => room?.setSources(s.playerId, sources));
  socket.on('pasted:add', ({ text } = {}, ack) => {
    if (typeof ack !== 'function') return;
    if (!room) return ack({ ok: false, error: 'Join a room first.' });
    ack(room.addPasted(s.playerId, String(text || '').slice(0, 400_000)));
  });
  socket.on('pasted:clear', () => room?.clearPasted(s.playerId));
  socket.on('deezer:add', async ({ text } = {}, ack) => {
    if (typeof ack !== 'function') return;
    if (!room) return ack({ ok: false, error: 'Join a room first.' });
    try {
      ack(await room.addDeezer(s.playerId, String(text || '').slice(0, 2000)));
    } catch {
      ack({ ok: false, error: 'Deezer didn’t answer. Try again in a moment.' });
    }
  });
  socket.on('deezer:toggle', ({ id } = {}) => room?.toggleDeezer(s.playerId, String(id || '')));
  socket.on('deezer:clear', () => room?.clearDeezer(s.playerId));
  socket.on('audio:mode', ({ mode } = {}) => room?.setAudio(s.playerId, mode));
  socket.on('settings:set', (settings) => room?.setSettings(s.playerId, settings));
  socket.on('game:start', () => room?.start(s.playerId));
  socket.on('answer', ({ choiceId } = {}) => room?.answer(s.playerId, choiceId));
  socket.on('track:like', async ({ index } = {}, ack) => {
    if (typeof ack !== 'function') return;
    if (!room) return ack({ ok: false, error: 'Join a room first.' });
    ack(await room.likeTrack(s.playerId, Number(index)));
  });
  socket.on('game:lobby', () => room?.backToLobby(s.playerId));
  socket.on('disconnect', () => {
    leaveCurrent(false);
    s.sockets = Math.max(0, s.sockets - 1);
    // Left the site (not just a reload): forget the Spotify login.
    if (!s.sockets) s.logoutTimer = setTimeout(() => !s.sockets && logOut(s), LOGOUT_AFTER_LEAVING_MS);
  });
});

// The launcher waits on this: it must not mistake another program on the same port for this game.
export const ready = new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', (e) => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use: is Earworm already running? Close it first.` : `Server error: ${e.message}`)));
});
ready.catch((e) => {
  if (process.env.EARWORM_LAUNCHER) return; // the launcher shows the message and keeps its window open
  console.error(e.message);
  process.exit(1);
});

server.listen(PORT, () => {
  if (process.env.EARWORM_LAUNCHER) return; // the launcher prints its own banner
  console.log(`Earworm running at ${LOCAL_URL}${BASE_URL !== LOCAL_URL ? ` (friends: ${BASE_URL})` : ''}`);
  if (!CLIENT_ID) console.log('Spotify isn’t set up yet: open the game on this computer to do it (once).');
});
