import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { Server } from 'socket.io';
import { createPkce, authorizeUrl, exchangeCode, SpotifyClient, hasStreaming, tokenHooks } from './lib/spotify.js';
import { createRememberStore } from './lib/remember.js';
import { createHistory } from './lib/history.js';
import { compressedStatic } from './lib/static.js';
import { Room } from './lib/room.js';
import { chartTracks, deezerListPage, deezerSearch } from './lib/deezer.js';
import { uid, roomCode, cleanName, trackKey } from './lib/util.js';

import { APP_DIR, DATA_DIR, SAVE_DIR, prepareAppFiles } from './lib/paths.js';
import { createLocalStore, cleanLocalSong, kindOf, CLIP_MAX_BYTES } from './lib/localsongs.js';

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
// Remembered logins (see lib/remember.js): the relay's "remember" page sits next to its login page.
const REMEMBER_PAGE = /\/callback\/?$/.test(RELAY) ? RELAY.replace(/callback\/?$/, 'remember/') : '';
// Clips and covers cut from players' own files (lib/localsongs.js).
const localStore = createLocalStore(process.env.EARWORM_LOCAL_DIR || path.join(SAVE_DIR, 'local'));
const history = createHistory(process.env.EARWORM_HISTORY_FILE || path.join(SAVE_DIR, 'heard.json')); // songs heard in every game hosted here
const remember = createRememberStore(process.env.EARWORM_REMEMBER_FILE || path.join(SAVE_DIR, 'remembered.json'));
// Clips nobody needs any more. Only when the players' file could be read: without it, every clip looks unused.
if (remember.readable) {
  const n = localStore.cleanUp(remember.mediaInUse());
  if (n) console.error(`[uploads] ${n} old files deleted (no player had them for 90 days)`);
}
const rememberedAuth = new WeakMap(); // a session's Spotify tokens -> its remembered login
tokenHooks.onRefresh = (auth) => {
  const id = rememberedAuth.get(auth);
  if (id) remember.update(id, auth);
};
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
// In memory, with a browser-session cookie. A session lasts while you're on the site; leave for a
// couple of minutes (or close the browser, or restart the server) and it ends. Your Spotify login
// comes back by itself next time if this host remembers you (lib/remember.js); "Log out" forgets you.

const sessions = new Map(); // sid -> session
const sessionsByPlayer = new Map(); // playerId -> session

function getSession(sid) {
  let s = sessions.get(sid);
  if (!s) {
    // rememberId: this browser's record on this host (lib/remember.js); savedDeezer / savedLocal: its Deezer music and songs from files to put back
    s = { sid, playerId: uid(9), name: '', spotify: null, profile: null, oauth: null, roomCode: null, sockets: 0, logoutTimer: null, rememberId: null, savedDeezer: null, savedLocal: null, savedExcluded: null, savedKept: null };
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
// Updates are compressed: each one is nearly the same as the one before, so it shrinks to little
// more than what changed.
const io = new Server({ serveClient: false, perMessageDeflate: { threshold: 1024 } });

const spotifyFor = (playerId) => {
  const s = sessionsByPlayer.get(playerId);
  return s?.spotify && CLIENT_ID ? new SpotifyClient(s.spotify, CLIENT_ID) : null;
};

/** The lists a player has played with, kept for next time (a new one mixes their older ones again). */
const keepLists = (playerId, lists) => {
  const s = sessionsByPlayer.get(playerId);
  if (!s) return;
  s.savedUsedLists = lists;
  remember.set(s.rememberId, 'usedLists', lists);
};

function createRoom() {
  const code = roomCode(new Set(rooms.keys()));
  const room = new Room(code, { emit: (sid, ev, data) => io.to(sid).emit(ev, data), spotifyFor, history, keepLists });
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
  translate: s.translate !== false, // Japanese names translated: this player's own choice
});

function refreshPlayerInRooms(s) {
  const room = s.roomCode && rooms.get(s.roomCode);
  if (!room) return;
  const { name, avatar, spotify } = playerInfo(s);
  room.updatePlayer(s.playerId, { name, avatar, spotify });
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
  // Then this host's id and its signature of the game address: the relay uses them to give this
  // browser a key for this host, so it can be logged in automatically next time.
  const state = RELAY
    ? [uid(16), Buffer.from(gameOrigin).toString('base64url'), ...(REMEMBER_PAGE ? [remember.hostId, remember.signOrigin(gameOrigin)] : [])].join('~')
    : uid(16);
  const redirectUri = RELAY || redirectFor(req);
  req.session.oauth = { verifier, state, redirectUri, returnTo: safeReturn(req.query.return) };
  res.redirect(authorizeUrl({ clientId: CLIENT_ID, redirectUri, state, challenge }));
});

app.get('/callback', async (req, res) => {
  const s = req.session;
  const oauth = s.oauth;
  s.oauth = null;
  const back = oauth?.returnTo || '/';
  // why: a reason the page explains itself, and keeps on screen (instead of a passing message)
  const fail = (msg, why = null) => res.redirect(`${back}?spotify_error=${encodeURIComponent(msg)}${why ? `&spotify_why=${why}` : ''}`);
  if (req.query.error) return fail(req.query.error === 'access_denied' ? 'You cancelled the Spotify login.' : String(req.query.error));
  if (!oauth || req.query.state !== oauth.state) return fail('Login expired, please try again.');
  try {
    const tokens = await exchangeCode({ clientId: CLIENT_ID, redirectUri: oauth.redirectUri, code: String(req.query.code), verifier: oauth.verifier });
    s.spotify = tokens;
    const me = await new SpotifyClient(s.spotify, CLIENT_ID).me();
    s.profile = { id: me.id, name: me.display_name || me.id, image: me.images?.[0]?.url || null, product: me.product || null };
    s.name = cleanName(s.profile.name);
    // The relay passed this browser's key for this host: remember the login under it.
    if (REMEMBER_PAGE && remember.validKey(req.query.ew_key)) {
      s.rememberId = remember.remember(String(req.query.ew_key), s.spotify, s.profile);
      rememberedAuth.set(s.spotify, s.rememberId);
    }
    refreshPlayerInRooms(s);
    res.redirect(back);
  } catch (e) {
    s.spotify = null;
    s.profile = null;
    if (/403/.test(e.message)) {
      return fail('Your Spotify account isn’t on this game’s list, so it can’t log in here. Join without Spotify instead and paste your songs in the room.', 'not-listed');
    }
    fail(`Spotify login failed: ${e.message}.`);
  }
});

// "Log out": also forgets the remembered Spotify login, so the next visit asks for Spotify again.
app.post('/api/spotify/logout', (req, res) => {
  remember.forgetSpotify(req.session.rememberId);
  logOut(req.session);
  res.json({ ok: true });
});

// Back with this browser's key for this host (from the relay's remember page): log in with the
// login kept under it. Only the token is refreshed (no other Spotify request), so this works
// even while Spotify has paused the app.
// Everyone gets a key on their first visit, so their name and Deezer music can be kept too.
app.post('/api/remember', async (req, res) => {
  const s = req.session;
  const key = req.body?.key;
  if (!remember.validKey(key)) return res.json({ ok: false });
  s.rememberId = remember.idOf(key);
  const rec = remember.find(key);
  if (rec?.name && !s.name) s.name = cleanName(rec.name);
  if (rec?.deezer) s.savedDeezer = rec.deezer;
  if (rec?.spotLists) s.savedSpotLists = rec.spotLists;
  if (rec?.local) s.savedLocal = rec.local;
  if (rec?.usedLists) s.savedUsedLists = rec.usedLists;
  if (rec?.excluded) s.savedExcluded = rec.excluded;
  if (rec?.kept) s.savedKept = rec.kept;
  if (typeof rec?.translate === 'boolean') s.translate = rec.translate;
  let error = null;
  if (rec?.auth && !s.spotify && CLIENT_ID) {
    rememberedAuth.set(rec.auth, rec.id);
    try {
      await new SpotifyClient(rec.auth, CLIENT_ID).token();
      s.spotify = rec.auth;
      s.profile = rec.profile;
      s.name = cleanName(rec.profile?.name || s.name || '');
      remember.update(rec.id, rec.auth);
    } catch (e) {
      // Refused for good (access removed in Spotify, or the app changed): forget the login.
      if (/token error/i.test(e.message)) remember.forgetSpotify(rec.id);
      error = e.message;
    }
  }
  refreshPlayerInRooms(s);
  res.json({ ok: true, spotify: !!s.spotify, error });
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
    remembered: !!(s.spotify && remember.hasSpotify(s.rememberId)), // logged in by itself next time
    remembering: !!s.rememberId, // name and Deezer music are kept for next time
    // Where to get this browser's key for this host (once per visit).
    remember:
      REMEMBER_PAGE && !s.rememberId
        ? (() => {
            const origin = host ? LOCAL_URL : BASE_URL;
            return { page: REMEMBER_PAGE, host: remember.hostId, origin, sig: remember.signOrigin(origin) };
          })()
        : null,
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

// The lobby's search box: songs, artists, albums and playlists by name, from Deezer (no login).
app.get('/api/music-search', async (req, res) => {
  const s = req.session;
  if (!s.roomCode || !rooms.get(s.roomCode)?.players.has(s.playerId)) return res.status(403).json({ error: 'Join a room first.' });
  try {
    res.json({ results: await deezerSearch(req.query.q) });
  } catch (e) {
    res.status(424).json({ error: e.message }); // 424, not 5xx: see below
  }
});

// The songs of one of the player's lists, a page at a time, each marked if they left it out.
//   source=spotify&id=<playlist id | liked>  (their Spotify login; a playlist added by link: anyone's in the room)
//   source=deezer&kind=playlist|album|artist&id=<id>
//   source=pasted  (their pasted songs, looked up as needed)
app.get('/api/list-songs', async (req, res) => {
  const s = req.session;
  const room = s.roomCode && rooms.get(s.roomCode);
  if (!room?.players.has(s.playerId)) return res.status(403).json({ error: 'Join a room first.' });
  const { source, id = '', kind = '', offset = 0 } = req.query;
  try {
    let page;
    const linked = source === 'spotify' && room.spotListPage(s.playerId, id, offset);
    if (linked) page = await linked;
    else if (source === 'spotify') {
      if (!s.spotify) return res.status(401).json({ error: 'Log in with Spotify first.' });
      if (id !== 'liked' && !/^[\w-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Unknown playlist.' });
      page = await new SpotifyClient(s.spotify, CLIENT_ID).listPage(id, offset);
    } else if (source === 'deezer') {
      if (!['playlist', 'album', 'artist'].includes(kind) || !/^\d{1,20}$/.test(id)) return res.status(400).json({ error: 'Unknown Deezer list.' });
      page = await deezerListPage(kind, id, offset);
    } else if (source === 'pasted') {
      page = await room.pastedPage(s.playerId, offset);
    } else return res.status(400).json({ error: 'Unknown list.' });
    res.json({
      ...page,
      songs: page.songs.map((t) => ({ key: t.key, title: t.title, artist: t.artists.join(', '), image: t.image || null, out: room.isExcluded(s.playerId, t.key), keep: room.isKept(s.playerId, t.key), ...(t.unplayable ? { unplayable: true } : {}) })),
    });
  } catch (e) {
    // 424, not 5xx: the tunnel replaces 5xx answers with its own error page.
    res.status(424).json({ error: e.message, retryAfter: e.retryAfter || null });
  }
});

// A clip or cover cut from a player's file, uploaded by their browser (only while in a room).
app.post('/api/local/file', express.raw({ type: ['audio/wav', 'image/jpeg'], limit: CLIP_MAX_BYTES }), (req, res) => {
  if (!req.session.roomCode || !rooms.get(req.session.roomCode)) return res.status(403).json({ ok: false, error: 'Join a room first.' });
  const kind = kindOf(req.headers['content-type']);
  if (!kind || !Buffer.isBuffer(req.body)) return res.status(400).json({ ok: false, error: 'Only WAV clips and JPEG covers can be uploaded.' });
  try {
    res.json({ ok: true, id: localStore.save(req.body, kind) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});
app.get('/media/:file', (req, res) => {
  const m = /^([a-f0-9]{32}).(wav|jpg)$/.exec(req.params.file);
  if (!m || !localStore.has(m[1], m[2])) return res.status(404).end();
  // Named by their content: they never change.
  res.sendFile(localStore.pathOf(m[1], m[2]), { maxAge: '30d', immutable: true, headers: { 'Content-Type': localStore.typeOf(m[2]) } });
});

app.get('/r/:code', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.use(compressedStatic(PUBLIC_DIR));
app.use(express.static(PUBLIC_DIR));
// A refused upload (too big, cut off) answers in JSON, like the rest of the upload route.
app.use((err, req, res, next) => {
  if (req.path !== '/api/local/file') return next(err);
  res.status(err.status || 400).json({ ok: false, error: err.status === 413 ? 'That clip is too big.' : 'The upload didn’t arrive. Try again.' });
});

// ---------- realtime ----------

const server = http.createServer(app);
io.attach(server);

io.use((socket, next) => {
  const sid = parseCookies(socket.handshake.headers.cookie).sid;
  if (!validSid(sid)) return next(new Error('no-session'));
  socket.data.session = getSession(sid);
  next();
});

/**
 * A message the game can't handle (empty, or not in the expected form) is dropped, with a line in
 * the server window. Without this, one such message from anyone's browser stops the whole server,
 * and every game on it.
 */
function guardMessages(socket) {
  const listen = socket.on.bind(socket);
  socket.on = (event, handler) => listen(event, async (...args) => {
    try {
      await handler(...args);
    } catch (e) {
      console.error(`[socket] “${event}” dropped: ${e.message}`);
    }
  });
}

io.on('connection', (socket) => {
  guardMessages(socket); // before any socket.on below
  const s = socket.data.session;
  let room = null;
  s.sockets++;
  clearTimeout(s.logoutTimer);

  // This connection's network delay, measured by the server itself with round trips (so it
  // can't be faked): half the fastest recent one is taken off this player's answer times.
  const rtts = [];
  const measureLag = () => {
    const t0 = Date.now();
    socket.timeout(5000).emit('net:ping', (err) => {
      if (err) return;
      rtts.push(Date.now() - t0);
      if (rtts.length > 8) rtts.shift();
    });
  };
  for (let i = 0; i < 3; i++) setTimeout(measureLag, 300 + i * 400);
  const lagTimer = setInterval(measureLag, 10_000);
  const oneWayLag = () => (rtts.length ? Math.min(...rtts) / 2 : 0);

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
    socket.emit('chat:history', r.chatLog); // the conversation so far
    if (!s.spotify) remember.set(s.rememberId, 'name', s.name); // a guest's name, for next time
    r.restoreDeezer(s.playerId, s.savedDeezer); // their Deezer music, as they left it
    r.restoreSpotLists(s.playerId, s.savedSpotLists); // the Spotify playlists they added by link
    r.restoreLists(s.playerId, s.savedUsedLists); // the lists they already played with
    r.restoreExcluded(s.playerId, s.savedExcluded); // the songs they left out
    r.restoreKept(s.playerId, s.savedKept); // the songs they let come back
    r.restoreLocal(s.playerId, (s.savedLocal || []).map((x) => cleanLocalSong(x, localStore)).filter(Boolean)); // and their songs from files
    ack?.({ ok: true, code: r.code });
  };
  // Keeps one of this player's choices for next time (after each change): what the room has
  // (read with its getter), in the session (as `saved`) and remembered (as `field`).
  const keeper = (field, saved, read) => () => {
    if (!room) return;
    s[saved] = room[read](s.playerId);
    remember.set(s.rememberId, field, s[saved]);
  };
  // Keep this player's Deezer music for next time (after each change).
  const keepDeezer = keeper('deezer', 'savedDeezer', 'deezerOf');

  const keepSpotLists = keeper('spotLists', 'savedSpotLists', 'spotListsOf');

  const keepLocal = keeper('local', 'savedLocal', 'localOf');

  // Socket requests with an answer: false (and nothing more to do) without an answer to send or
  // outside a room, where the answer says so.
  const inRoom = (ack) => {
    if (typeof ack !== 'function') return false;
    if (!room) ack({ ok: false, error: 'Join a room first.' });
    return !!room;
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
    if (!inRoom(ack)) return;
    ack(room.addPasted(s.playerId, String(text || '').slice(0, 400_000)));
  });
  socket.on('pasted:clear', () => room?.clearPasted(s.playerId));
  socket.on('deezer:add', async ({ text } = {}, ack) => {
    if (!inRoom(ack)) return;
    try {
      const result = await room.addDeezer(s.playerId, String(text || '').slice(0, 2000));
      if (result.ok) {
        keepDeezer();
        keepExcluded(); // a song added on purpose is no longer left out
      }
      ack(result);
    } catch {
      ack({ ok: false, error: 'Deezer didn’t answer. Try again in a moment.' });
    }
  });
  socket.on('deezer:refresh', async (_data, ack) => {
    if (!inRoom(ack)) return;
    const result = await room.refreshDeezer(s.playerId).catch(() => ({ ok: false, error: 'Deezer didn’t answer. Try again in a moment.' }));
    if (result.ok) keepDeezer();
    ack(result);
  });
  socket.on('deezer:toggle', ({ id, kind } = {}) => {
    room?.toggleDeezer(s.playerId, String(id || ''), typeof kind === 'string' ? kind : null);
    keepDeezer();
  });
  socket.on('deezer:clear', () => {
    room?.clearDeezer(s.playerId);
    keepDeezer(); // "Remove" also forgets it
  });
  // Spotify playlists added by link.
  socket.on('spotlist:add', async ({ text } = {}, ack) => {
    if (!inRoom(ack)) return;
    const result = await room.addSpotifyLists(s.playerId, String(text || '').slice(0, 10_000)).catch(() => ({ ok: false, added: [], failed: ['Spotify didn’t answer. Try again in a moment.'] }));
    if (result.ok) keepSpotLists();
    ack(result);
  });
  socket.on('spotlist:remove', ({ id } = {}) => {
    room?.removeSpotifyList(s.playerId, String(id || ''));
    keepSpotLists();
  });
  // Songs the player leaves out of their lists (and puts back).
  const keepExcluded = keeper('excluded', 'savedExcluded', 'excludedOf');
  socket.on('song:exclude', ({ key, out = true } = {}) => {
    room?.setExcluded(s.playerId, String(key || ''), out !== false);
    keepExcluded();
  });
  socket.on('song:exclude-many', ({ keys, out = true } = {}) => {
    room?.setExcludedMany(s.playerId, Array.isArray(keys) ? keys.map(String) : [], out !== false);
    keepExcluded();
  });
  socket.on('song:include-all', () => {
    room?.clearExcluded(s.playerId);
    keepExcluded();
  });
  // Songs the player lets come back even if they were just heard.
  const keepKept = keeper('kept', 'savedKept', 'keptOf');
  socket.on('song:keep', ({ key, on = true } = {}) => {
    room?.setKept(s.playerId, String(key || ''), on !== false);
    keepKept();
  });
  // Songs from the player's own files: the clips are uploaded first (/api/local/file).
  socket.on('local:add', ({ songs } = {}, ack) => {
    if (!inRoom(ack)) return;
    const clean = (Array.isArray(songs) ? songs : []).slice(0, 50).map((x) => cleanLocalSong(x, localStore)).filter(Boolean);
    if (!clean.length) return ack({ ok: false, error: 'That song’s clip didn’t arrive. Try again.' });
    const result = room.addLocal(s.playerId, clean);
    if (result.ok) keepLocal();
    ack(result);
  });
  socket.on('local:remove', ({ key } = {}) => {
    room?.removeLocal(s.playerId, String(key || ''));
    keepLocal();
  });
  // Songs saved here under this player's name, for when their browser isn't recognised.
  const savedUploads = () => {
    const have = new Set((room.localOf(s.playerId) || []).map((x) => trackKey(x.title, x.artist)));
    const saved = remember.uploadsOf(s.name, s.rememberId);
    const songs = saved.songs.map((x) => cleanLocalSong(x, localStore)).filter((x) => {
      const key = x && trackKey(x.title, x.artist);
      return key && !have.has(key) && have.add(key);
    });
    return { songs, lastUsed: saved.lastUsed };
  };
  socket.on('local:saved', (_data, ack) => {
    if (!inRoom(ack)) return;
    const { songs, lastUsed } = savedUploads();
    ack({ ok: true, count: songs.length, lastUsed });
  });
  socket.on('local:bring', (_data, ack) => {
    if (!inRoom(ack)) return;
    const result = room.addLocal(s.playerId, savedUploads().songs, { isNew: false });
    if (result.ok) keepLocal();
    ack(result);
  });
  socket.on('local:clear', () => {
    room?.clearLocal(s.playerId);
    keepLocal(); // "Remove all" also forgets them
  });
  socket.on('audio:mode', ({ mode } = {}) => room?.setAudio(s.playerId, mode));
  socket.on('settings:set', (settings) => room?.setSettings(s.playerId, settings));
  socket.on('game:start', (_data, ack) => {
    const res = room ? room.startWhenReady(s.playerId) : { ok: false };
    if (typeof ack === 'function') ack(res);
  });
  socket.on('ready:set', ({ ready } = {}) => room?.setReady(s.playerId, ready));
  socket.on('answer', ({ choiceId } = {}) => room?.answer(s.playerId, choiceId, oneWayLag()));
  socket.on('react', ({ emoji } = {}) => room?.react(s.playerId, String(emoji || '')));
  socket.on('chat:say', ({ text } = {}) => room?.say(s.playerId, text));
  // Japanese names in romaji and English, or as they are: for this player only, kept for next time.
  socket.on('pref:translate', ({ on } = {}) => {
    s.translate = !!on;
    remember.set(s.rememberId, 'translate', s.translate);
    room?.setTranslate(s.playerId, s.translate);
  });
  // Clock sync: browsers measure round trips to know the server's time to a few ms.
  socket.on('time:ping', (ack) => typeof ack === 'function' && ack(Date.now()));
  socket.on('track:like', async ({ index, like = true } = {}, ack) => {
    if (!inRoom(ack)) return;
    ack(await room.likeTrack(s.playerId, Number(index), like !== false));
  });
  // ♥ with the Deezer extension: the song's Deezer id (the extension saves it in the player's own tab).
  socket.on('track:deezer', async ({ index } = {}, ack) => {
    if (inRoom(ack)) ack(await room.deezerIdOf(Number(index)));
  });
  // …and once it's saved there: tells everyone, like a save on Spotify does.
  socket.on('track:liked', ({ index } = {}) => room?.likedOnDeezer(s.playerId, Number(index)));
  socket.on('game:lobby', () => room?.backToLobby(s.playerId));
  socket.on('night:end', () => room?.endNight(s.playerId));
  socket.on('disconnect', () => {
    clearInterval(lagTimer);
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
