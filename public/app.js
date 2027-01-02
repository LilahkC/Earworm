/* global io */
// Earworm client: renders whatever `room:state` the server sends, plus the home screen.
import { Turntable, Ambient, PALETTE, confetti, countUp, coverColor, coverWall, flip } from './fx.js';
import { ACCEPT as LOCAL_ACCEPT, isSongFile, prepareSong } from './localfiles.js';

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const $soundPrompt = document.getElementById('sound-prompt');
const socket = io({ autoConnect: false });

const S = {
  openLists: new Set(), // players whose list names are shown in the lobby
  moreOpts: true, // the settings card's "More options": open until the player folds it
  me: null, // { playerId, name, spotify, spotifyConfigured }
  room: null, // latest room:state
  library: null, // { likedTotal, playlists }
  libraryState: 'idle', // idle | loading | ready | error
  filter: '',
  find: { q: '', state: 'idle', results: [], error: null, seq: 0, adding: new Set() }, // the music card's search box
  loginProblem: null, // why Spotify refused this player's login ('not-listed'), until they close the message
  offset: 0, // serverNow - clientNow
  joinError: null,
  pendingCode: null,
  covers: [], // chart covers for the home wall and the Top Charts tile
  accent: PALETTE[0], // color of the current round (from the album cover once revealed)
  viewKey: null,
  seen: new Set(), // ids already shown (players, answers), to animate only newcomers
  saved: new Map(), // ♥ clicks this visit: song → in Liked Songs or not (wins over what the game knew)
  saving: new Set(),
};

const ROUND_OPTIONS = [5, 10, 15, 20]; // quick picks; any number up to MAX_ROUNDS can be typed
const MAX_ROUNDS = 50;
const TIME_OPTIONS = [10, 15, 20, 30];
const CHOICE_OPTIONS = [2, 4, 6]; // answers per round
// One colour per answer: the four of the theme, then two more for 6-answer games.
const CHOICE_COLORS = [...PALETTE, '#ffb347', '#ff8ad8'];
const COLORS = ['#d4ff3a', '#ff5d73', '#5ce1e6', '#ffb347', '#b18cff', '#7dffa1', '#ff8fd8', '#ffe45c'];
const CHART_COLOR = '#8c7fa3';

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let volume = store.get('volume', 0.8);
const turntable = new Turntable();
const ambient = new Ambient();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const now = () => Date.now() + S.offset;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmt = (n) => Number(n || 0).toLocaleString();
// Keeps looping CSS animations continuous across re-renders.
const phaseDelay = (periodMs, extra = 0) => `animation-delay:-${((Date.now() % periodMs) / 1000 + extra).toFixed(2)}s`;

function toast(msg, ms = 2800) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.remove('show'), ms);
}

function colorOf(id) {
  if (id === 'charts') return CHART_COLOR;
  const i = S.room ? S.room.players.findIndex((p) => p.id === id) : -1;
  if (i >= 0) return COLORS[i % COLORS.length];
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

function avatar(p, cls = '') {
  const ring = `--ring:${colorOf(p.id)}`;
  if (p.avatar) return `<img class="avatar ${cls}" style="${ring}" src="${esc(p.avatar)}" alt="" referrerpolicy="no-referrer">`;
  return `<span class="avatar ${cls}" style="${ring};background:${colorOf(p.id)}" aria-hidden="true">${esc((p.name || '?').trim()[0]?.toUpperCase() || '?')}</span>`;
}

/** true the first time an id is rendered in a given scope (used for pop-in animations) */
function isNew(scope, id) {
  const k = `${scope}:${id}`;
  if (S.seen.has(k)) return false;
  S.seen.add(k);
  return true;
}

/** Everyone who has the song somewhere in their library (any playlist, Liked Songs, Deezer…). */
function holdersLine(holders) {
  if (!holders?.length) return '';
  return `<div class="holders"><span class="label">Also in</span>${holders.map((h) => `
    <span class="holder" title="${esc(h.name)} has it in: ${esc(h.where.join(', '))}${h.more ? ` and ${h.more} more` : ''}">
      <i style="background:${colorOf(h.id)}"></i><b>${esc(h.name)}</b> · ${esc(h.where.join(', '))}${h.more ? ` +${h.more}` : ''}
    </span>`).join('')}</div>`;
}

const savedKey = (t) => `${t.title}|${t.artists?.[0]}`;
/** In my Liked Songs: my own ♥ clicks first, else what the game found out. */
const isSaved = (t) => (S.saved.has(savedKey(t)) ? S.saved.get(savedKey(t)) : !!t.inMyLiked);
const spotifyLink = (t) => (t.spotifyId
  ? `https://open.spotify.com/track/${encodeURIComponent(t.spotifyId)}`
  : `https://open.spotify.com/search/${encodeURIComponent(`${t.title} ${t.artists?.[0] || ''}`)}`);

/** ♥ with the Deezer extension on: in my Deezer Favourite tracks? My own clicks first, else what Deezer said. */
const dzKeyOf = (t) => `dz:${savedKey(t)}`;
const isDzSaved = (t) => (S.saved.has(dzKeyOf(t)) ? S.saved.get(dzKeyOf(t)) : !!(t.deezerId && DZ.fav?.has(String(t.deezerId))));

/** ♥ Save to your Deezer Favourite tracks (with the Deezer extension on). */
function deezerSaveButton(t, index, small) {
  const saved = isDzSaved(t);
  const busy = S.saving.has(dzKeyOf(t));
  const label = saved ? `In your Deezer Favourite tracks. Click to remove “${t.title}”` : `Save “${t.title}” to your Deezer Favourite tracks`;
  return `<button class="btn btn-small save-btn deezer ${saved ? 'saved' : ''} ${small ? 'mini' : ''}" data-action="like" data-index="${index}"
    aria-pressed="${saved}" ${busy ? 'aria-disabled="true"' : ''} title="${esc(label)}" aria-label="${esc(label)}">
    ${busy ? '…' : saved ? (small ? '♥' : '♥ In Favourites') : small ? '♡' : '♡ Save to Deezer'}</button>`;
}

/** ♥ Save to your Deezer favourites (Deezer extension on), your Spotify Liked Songs (Spotify players), or open it in Spotify (everyone else). */
function saveButton(t, index, small = false) {
  if (dzCanSave()) return deezerSaveButton(t, index, small);
  if (!S.me?.spotify) {
    return `<a class="btn btn-small btn-ghost save-btn" target="_blank" rel="noopener" href="${spotifyLink(t)}" title="Open it in Spotify to like it there">Open in Spotify ↗</a>`;
  }
  const saved = isSaved(t);
  // Already in one of your playlists (and not in Liked Songs): you have it, no ♥.
  if (!saved && t.inMyPlaylists?.length) {
    const where = t.inMyPlaylists.join(', ');
    return `<span class="have-it ${small ? 'mini' : ''}" title="${esc(`In your playlist${t.inMyPlaylists.length > 1 ? 's' : ''}: ${where}`)}">${small ? '✓' : `✓ In “${esc(t.inMyPlaylists[0])}”${t.inMyPlaylists.length > 1 ? ` +${t.inMyPlaylists.length - 1}` : ''}`}</span>`;
  }
  const busy = S.saving.has(savedKey(t));
  const label = saved ? `In your Liked Songs. Click to remove “${t.title}”` : `Save “${t.title}” to your Spotify Liked Songs`;
  return `<button class="btn btn-small save-btn ${saved ? 'saved' : ''} ${small ? 'mini' : ''}" data-action="like" data-index="${index}"
    aria-pressed="${saved}" ${busy ? 'aria-disabled="true"' : ''} title="${esc(label)}" aria-label="${esc(label)}">
    ${busy ? '…' : saved ? (small ? '♥' : '♥ Saved') : small ? '♡' : '♡ Save to Liked'}</button>`;
}

const ordinal = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`);
const secs = (ms) => `${(Math.max(0, ms || 0) / 1000).toFixed(1)} s`;
/** Players who answered this song, in the order they clicked. */
const byAnswerOrder = (players) => players.filter((p) => p.answerRank).sort((a, b) => a.answerRank - b.answerRank);

/** Host only: remove a player (and all their songs) from the room. */
const kickButton = (p) =>
  isHost() && p.id !== S.room.you
    ? `<button class="kick" data-action="kick" data-id="${esc(p.id)}" data-name="${esc(p.name)}" title="Remove ${esc(p.name)} and their songs" aria-label="Remove ${esc(p.name)} and their songs">✕</button>`
    : '';

const myPlayer = () => S.room?.players.find((p) => p.id === S.room.you);
/** The game on screen, while one plays (null in the lobby, while loading and at the end). */
function liveGame() {
  return S.room?.state === 'playing' ? S.room.game : null;
}
/** Players, best score first. */
function byScore(players) {
  return [...players].sort((a, b) => b.score - a.score);
}
const isHost = () => S.room && S.room.hostId === S.room.you;
const logo = () => `<a class="logo" href="/" data-action="home"><span class="logo-disc" aria-hidden="true"></span>Earworm</a>`;

function sourceSummary(p) {
  const left = p.excludedCount ? ` · ${plural(p.excludedCount, 'song')} left out` : '';
  return musicSummary(p) + left;
}
function musicSummary(p) {
  const own = [];
  if (p.local?.count) own.push(plural(p.local.count, 'song') + ' from files');
  if (p.pasted?.count) own.push(plural(p.pasted.count, 'pasted song'));
  if (p.deezer?.picks?.length) own.push(`${plural(p.deezer.picks.length, 'Deezer list')}`);
  if (p.deezer?.songCount) own.push(plural(p.deezer.songCount, 'Deezer song'));
  if (p.spotLists?.length) own.push(plural(p.spotLists.length, 'Spotify link'));
  if (!p.spotify) return own.length ? `Guest · ${own.join(' + ')} · ~${fmt(p.estimate)} songs` : 'Guest · no songs added yet';
  if (p.sources.liked) own.push('Liked Songs');
  if (p.sources.playlists.length) own.push(plural(p.sources.playlists.length, 'playlist'));
  if (!own.length) return 'Spotify linked · nothing picked yet';
  return `${own.join(' + ')} · ~${fmt(p.estimate)} songs`;
}

// ---------------------------------------------------------------- views

const loginHref = () => `/login?return=${encodeURIComponent(S.pendingCode ? `/r/${S.pendingCode}` : location.pathname)}`;

function homeCard() {
  const me = S.me;
  if (!me?.spotifyConfigured && me?.host && !S.skipSetup) return viewSetup();
  if (me?.spotifyConfigured && !me.spotify) return viewLogin();
  return viewPlay();
}

/** Join a room or create one: two tabs, so each button has its own clear field. */
function joinCreate(guest) {
  const tab = S.homeTab || (S.me?.host ? 'create' : 'join');
  const as = guest ? ' as a guest' : '';
  return `<div class="tabs tabs-wide" role="tablist" aria-label="Join or create">
      <button role="tab" aria-selected="${tab === 'join'}" class="${tab === 'join' ? 'on' : ''}" data-action="home-tab" data-tab="join">Join a room</button>
      <button role="tab" aria-selected="${tab === 'create'}" class="${tab === 'create' ? 'on' : ''}" data-action="home-tab" data-tab="create">Create a room</button>
    </div>
    ${tab === 'join'
      ? `<div class="join-row">
          <input class="input input-code" id="code" maxlength="4" placeholder="CODE" autocomplete="off" spellcheck="false" aria-label="Room code">
          <button class="btn btn-primary" data-action="join">Join${as}</button>
        </div>`
      : `<button class="btn btn-primary btn-big" data-action="create">Create a room${as}</button>`}`;
}

/** Spotify login gate: the first time. After that, the host remembers you (until you log out). */
function viewLogin() {
  const code = S.pendingCode;
  return `<section class="card join-card glass">
    <h2 class="join-title">${code ? `Join room ${esc(code)}` : 'Let’s play'}</h2>
    <div>
      <a class="btn btn-spotify btn-big btn-block" href="${loginHref()}">${spotifyIcon()} Log in with Spotify</a>
      <p class="muted small center" style="margin:8px 0 0">Brings your playlists and liked songs. Log in once: next time, the host’s link logs you in by itself.</p>
    </div>
    ${loginProblem()}
    ${S.joinError ? `<div class="notice">${esc(S.joinError)}</div>` : ''}
    <div class="or">or play as a guest</div>
    <input class="input" id="name" maxlength="20" autocomplete="nickname" placeholder="Your name" aria-label="Your name" value="${esc(S.me?.name || '')}">
    ${code
      ? `<button class="btn btn-primary btn-big" data-action="join" data-code="${esc(code)}">Join room ${esc(code)} as a guest</button>`
      : joinCreate(true)}
    <p class="small muted center" style="margin:0">Guests search for songs or paste a playlist link, once in the room.</p>
  </section>`;
}

/** Spotify refused the login: what to do about it. Stays until closed (or until a login works). */
function loginProblem() {
  if (S.loginProblem !== 'not-listed' || S.me?.spotify) return '';
  const host = S.room?.players.find((p) => p.id === S.room.hostId)?.name || 'the host';
  const fix = S.me?.host
    ? 'In the <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">Spotify developer dashboard</a>, open your app’s <b>User Management</b>, add this account’s email (5 friends at most), then log in again.'
    : `Send ${esc(host)} the <b>email of your Spotify account</b>: they add it to the game’s list (5 friends at most), then you log in again.`;
  return `<div class="notice login-problem">
    <b>Your Spotify account isn’t on this game’s list yet.</b>
    <p class="small">${fix}</p>
    <p class="small">Or play without logging in: once in the room, search for songs or paste a public Spotify playlist link.</p>
    <button class="btn btn-small btn-ghost" data-action="close-login-problem">Got it</button>
  </div>`;
}

const spotifyIcon = () => `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill="#06190d"/><path d="M6.5 9.3c3.8-1.1 8.2-.8 11.3 1M7.2 12.4c3.2-.9 6.6-.6 9.3.9M7.8 15.3c2.6-.7 5.2-.5 7.4.7" stroke="#1ed760" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>`;

/** One-time setup, only on the computer running the game. */
function viewSetup() {
  const me = S.me;
  const uris = me.redirectUris || [];
  return `<section class="card join-card glass setup">
    <div>
      <div class="label">One-time setup · only you see this</div>
      <h2 style="font-size:1.5rem;margin-top:6px">Connect the game to Spotify</h2>
      <p class="muted small" style="margin:6px 0 0">Spotify only lets registered apps show “Log in with Spotify”. Register this game once (2 minutes). Your friends never do this.</p>
    </div>
    <ol class="steps">
      <li>Open the <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">Spotify developer dashboard</a> and click <b>Create app</b>. Any name works.</li>
      <li>Under <b>Redirect URIs</b>, add ${uris.length > 1 ? 'both of these' : 'this'}:
        ${uris.map((u) => `<span class="uri"><code>${esc(u)}</code><button class="btn btn-small" data-action="copy" data-text="${esc(u)}">Copy</button></span>`).join('')}</li>
      <li>Tick <b>Web API</b> and <b>Web Playback SDK</b>, then save.</li>
      <li>In the app’s <b>User Management</b>, add each friend’s Spotify email.</li>
      <li>Copy the app’s <b>Client ID</b> here:</li>
    </ol>
    <div class="join-row">
      <input class="input" id="client-id" maxlength="32" placeholder="Client ID" autocomplete="off" spellcheck="false" aria-label="Spotify Client ID">
      <button class="btn btn-primary" data-action="save-setup">Save</button>
    </div>
    ${S.setupError ? `<div class="notice">${esc(S.setupError)}</div>` : ''}
    <button class="btn btn-ghost btn-small" data-action="skip-setup">Skip for now and play the Top Charts</button>
  </section>`;
}

function viewHome() {
  return `
  <header class="appbar">${logo()}</header>
  <div class="home">
    ${heroHtml()}
    ${homeCard()}
  </div>`;
}

function heroHtml() {
  return `
    <section class="hero">
      <h1>Name that tune.<br><em class="shimmer" style="${phaseDelay(6000)}">Blend</em> your libraries.</h1>
      <ol class="hero-steps">
        <li><span class="step" aria-hidden="true">1</span>Everyone brings their music</li>
        <li><span class="step" aria-hidden="true">2</span>Hear a song, pick the title</li>
        <li><span class="step" aria-hidden="true">3</span>Faster answers score more</li>
      </ol>
    </section>`;
}

function viewPlay() {
  const me = S.me;
  const name = me?.name || '';
  const code = S.pendingCode || '';
  return `
    <section class="card join-card glass">
      <h2 class="join-title">${code ? `Join room ${esc(code)}` : 'Let’s play'}</h2>
      <div>
        <label class="label" for="name">Your name</label>
        <input class="input" id="name" maxlength="20" autocomplete="nickname" placeholder="What should we call you?" value="${esc(name)}" style="margin-top:8px">
      </div>
      ${code ? `
        <button class="btn btn-primary btn-big" data-action="join" data-code="${esc(code)}">Join room ${esc(code)}</button>
        <button class="btn btn-ghost" data-action="forget-code">Create my own room instead</button>
      ` : joinCreate(false)}
      ${S.joinError ? `<div class="notice">${esc(S.joinError)}</div>` : ''}
      ${spotifyBox(me?.spotify, me?.spotifyConfigured)}
    </section>`;
}

function spotifyBox(sp, configured) {
  if (sp) {
    return `<div class="spotify-box">
      ${sp.image ? `<img class="avatar" src="${esc(sp.image)}" alt="" referrerpolicy="no-referrer">` : `<span class="avatar" style="background:var(--spotify)" aria-hidden="true">♫</span>`}
      <div class="spacer"><div class="small muted">Logged in to Spotify</div><b>${esc(sp.name)}</b>
        ${S.me?.remembered ? '<div class="small muted">Remembered: you’ll be logged in automatically next time. Log out to be forgotten.</div>' : ''}</div>
      <button class="btn btn-small btn-ghost" data-action="spotify-logout" ${S.me?.remembered ? 'title="Log out and forget this login on this host"' : ''}>Log out</button>
    </div>`;
  }
  if (!configured) {
    return `<div class="spotify-box small muted"><div>${S.me?.host
      ? 'Spotify isn’t set up yet. <button class="btn btn-small" data-action="show-setup">Set it up</button>'
      : 'The host hasn’t connected Spotify yet, so this game uses the Top Charts.'}</div></div>`;
  }
  return '';
}

/** Spotify paused the app (too many requests): say so, and what still works. */
function pauseBanner(r) {
  const left = (r?.spotifyPausedUntil || 0) - now();
  if (left <= 0) return '';
  const m = Math.ceil(left / 60000);
  const wait = m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
  return `<div class="notice" style="margin-bottom:16px"><b>Spotify has paused this game for ${wait}</b> (too many requests to Spotify).
    Until then, Spotify playlists can’t be read and ♡ Save waits. Deezer, pasted songs and the Top Charts still work, and everyone hears 30-second clips.</div>`;
}

/** Host only: the friends' link changes each launch, so its Spotify redirect must be added each time. */
function hostBanner() {
  const me = S.me;
  if (!me?.host || !me.publicUrl || !me.spotifyConfigured || me.relay) return ''; // with the relay, nothing to do per launch
  const uri = `${me.publicUrl}/callback`;
  return `<div class="notice info host-banner">
    <div><b>Friends join at</b> <code>${esc(me.publicUrl)}</code> <button class="btn btn-small" data-action="copy" data-text="${esc(`${me.publicUrl}/r/${S.room?.code || ''}`)}">Copy invite</button></div>
    <div class="small" style="margin-top:6px">This link is new each launch. For friends to log in, add <code>${esc(uri)}</code> to your Spotify app’s Redirect URIs
      <button class="btn btn-small" data-action="copy" data-text="${esc(uri)}">Copy</button>
      <a class="btn btn-small btn-ghost" href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">Open dashboard</a></div>
  </div>`;
}

/** The bar on top of every room screen: room code (copies the invite), how you hear the songs, volume, leave. */
function appBar() {
  const r = S.room;
  if (!r) return `<header class="appbar">${logo()}</header>`;
  const g = r.state === 'playing' ? r.game : null;
  const full = g
    ? (SP.ready && !!g.spotifyUri) || (DZ.ready && !!g.deezerId)
    : SP.ready || DZ.ready;
  const mode = full ? (DZ.ready && !SP.ready ? 'Full songs · Deezer' : 'Full songs') : 'Clips';
  const modeTitle = full ? 'You hear the full songs' : 'You hear 30-second clips';
  return `<header class="appbar">
    ${logo()}
    <button class="code-pill" data-action="copy-link" title="Copy the invite link" aria-label="Room ${esc(r.code.split('').join(' '))}. Copy the invite link">${esc(r.code)}<small>Copy link</small></button>
    <span class="spacer"></span>
    <span class="meta-pill ${full ? 'full' : 'clips'}" title="${modeTitle}">${mode}</span>
    ${g ? `<button class="meta-pill jp-pill ${r.translate ? 'on' : ''}" data-action="toggle-jp" aria-pressed="${!!r.translate}" title="Japanese songs in romaji, artists’ names in English (just for you)" aria-label="Japanese songs in romaji, artists’ names in English (just for you)">あ<span class="jp-label"> → Romaji</span></button>` : ''}
    <label class="vol" title="Volume"><span aria-hidden="true">🔈</span><input type="range" id="volume" min="0" max="1" step="0.05" value="${volume}" aria-label="Volume"></label>
    ${(g || r.state === 'loading') && r.hostId === r.you ? `<button class="btn btn-small btn-ghost end-game ${S.confirmEnd ? 'confirm' : ''}" data-action="end-game" title="End this game for everyone and go back to the lobby">${S.confirmEnd ? 'Sure? End it' : 'End game'}</button>` : ''}
    <button class="btn btn-small btn-ghost" data-action="leave">Leave</button>
  </header>`;
}

/** The song's emojis: everyone sees what's sent; the buttons show once you've answered, and at the reveal. */
function reactionsRow(g) {
  if (!g.reactions?.length) return '';
  return `<div class="reactions" role="group" aria-label="React (everyone sees it)">${g.reactions.map(([e, name]) => `<button type="button" class="react-btn" data-action="react" data-emoji="${e}" aria-label="${name}" title="${name}">${e}</button>`).join('')}</div>`;
}

/** The one main action of the screen, always at the bottom. */
function actionBar(status, buttons) {
  return `<div class="actionbar-space" aria-hidden="true"></div>
  <div class="actionbar" role="region" aria-label="Next step">
    <div class="actionbar-in">
      <div class="actionbar-status">${status}</div>
      <div class="actionbar-buttons">${buttons}</div>
    </div>
  </div>`;
}

const hasMusic = (p) => !!((p.spotify && (p.sources.liked || p.sources.playlists.length)) || p.local?.count || p.pasted?.count || p.deezer?.picks?.length || p.deezer?.songCount || p.spotLists?.length);

/** Everything a player added to the mix: Spotify Liked Songs and playlists, Deezer lists, pasted songs, files. */
function listsOf(p) {
  const out = [];
  if (p.spotify && p.sources.liked) out.push({ name: 'Liked Songs', via: 'Spotify', cls: 'liked', icon: '♥', open: { source: 'spotify', id: 'liked' } });
  for (const pl of p.spotify ? p.sources.playlists : []) out.push({ name: pl.name, via: 'Spotify', image: pl.image, n: pl.total, open: { source: 'spotify', id: pl.id } });
  for (const x of p.spotLists || []) out.push({ name: x.name, via: 'Spotify', image: x.image, n: x.total, open: { source: 'spotify', id: x.id } });
  for (const x of p.deezer?.picks || []) out.push({ name: x.loved ? 'Loved tracks' : x.name, via: 'Deezer', image: x.loved ? null : x.image, cls: x.loved ? 'dz-loved' : '', icon: x.loved ? '♥' : '♫', n: x.total, open: { source: 'deezer', kind: x.kind || 'playlist', id: x.id } });
  if (p.deezer?.songCount) out.push({ name: 'Deezer songs', via: 'Deezer', image: p.deezer.songImage, n: p.deezer.songCount });
  if (p.pasted?.count) out.push({ name: 'Pasted songs', via: 'Spotify', image: p.pasted.image, icon: '📋', n: p.pasted.count, open: p.pasted.status === 'ready' ? { source: 'pasted' } : null });
  // One per folder they came from; songs picked one by one: "Songs from files".
  for (const f of p.local?.count ? p.local.folders || [{ name: null, count: p.local.count, image: p.local.image }] : []) {
    out.push({ name: f.name || 'Songs from files', via: 'Files', image: f.image, icon: '📁', n: f.count });
  }
  return out;
}

/** A row of covers under each player; click it to see the lists' names. */
function playerLists(p) {
  const lists = listsOf(p);
  if (!lists.length) return '';
  const open = S.openLists.has(p.id);
  const label = (x) => `${x.name} (${x.via}${x.n ? `, ${fmt(x.n)} songs` : ''})`;
  const max = 7;
  const covers = lists.slice(0, max).map((x) => `<span class="mini-cover ${x.cls || ''}" data-tip="${esc(label(x))}">${x.image ? `<img src="${esc(x.image)}" alt="" loading="lazy">` : `<span aria-hidden="true">${x.icon || '♫'}</span>`}</span>`).join('');
  return `<button type="button" class="list-strip" data-action="toggle-lists" data-id="${esc(p.id)}" aria-expanded="${open}"
      aria-label="${esc(p.name)}’s music: ${esc(plural(lists.length, 'list'))}. ${open ? 'Hide' : 'Show'} the names">
      ${covers}${lists.length > max ? `<span class="mini-cover more" data-tip="${esc(lists.slice(max).map(label).join('\n'))}">+${lists.length - max}</span>` : ''}
    </button>
    ${open ? `<ul class="list-names">${lists.map((x) => {
      const text = `<span class="t">${esc(x.name)}</span> <span class="muted">· ${esc(x.via)}${x.n ? ` · ${fmt(x.n)}` : ''}</span>`;
      // Your own lists open (to leave songs out); others' don't: their songs would spoil the game.
      return `<li>${p.id === S.room?.you && x.open ? `<button type="button" class="link-btn" ${listAttrs({ ...x.open, name: x.name, image: x.image })} title="See the songs, leave some out">${text} ›</button>` : text}</li>`;
    }).join('')}</ul>` : ''}`;
}

// The name of the list under the mouse. Not a `title`: the browser cancels those each time the lobby
// is redrawn (someone joins, adds music…). This label lives outside #app, so it stays.
const $tip = document.createElement('div');
$tip.id = 'tip';
$tip.hidden = true;
$tip.setAttribute('aria-hidden', 'true'); // screen readers have the names on the buttons
document.body.append($tip);
let mouseAt = null;

/** The cover nearest to the mouse in a row of them: the gaps and the edges count too. */
function coverAt(strip, { x, y }) {
  let best = null;
  let nearest = 6; // px
  for (const el of strip.querySelectorAll('.mini-cover')) {
    const r = el.getBoundingClientRect();
    const away = Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
    if (away < nearest) [best, nearest] = [el, away];
  }
  return best;
}

function updateTip(under = mouseAt && document.elementFromPoint(mouseAt.x, mouseAt.y)) {
  const strip = under?.closest?.('.list-strip');
  let el = strip && coverAt(strip, mouseAt);
  let text = el?.dataset.tip;
  if (!strip) {
    // The lists to pick from: their name is written there, so only when it's cut short.
    el = under?.closest?.('.source');
    const name = el?.querySelector('.t');
    text = name && name.scrollWidth > name.clientWidth ? name.textContent : '';
  }
  $tip.hidden = !text;
  if (!text) return;
  if ($tip.textContent !== text) $tip.textContent = text;
  const r = el.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = $tip;
  $tip.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, document.documentElement.clientWidth - w - 8))}px`;
  $tip.style.top = `${r.top - h - 8 >= 8 ? r.top - h - 8 : r.bottom + 8}px`;
}

document.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return; // a tap opens the names instead
  mouseAt = { x: e.clientX, y: e.clientY };
  updateTip(e.target);
});
document.addEventListener('scroll', () => { if (!$tip.hidden) updateTip(); }, true);
document.documentElement.addEventListener('pointerleave', () => { mouseAt = null; $tip.hidden = true; });

const listAttrs = (x) => `data-action="open-list" data-source="${esc(x.source)}" data-id="${esc(x.id || '')}" data-kind="${esc(x.kind || '')}" data-name="${esc(x.name)}" data-image="${esc(x.image || '')}"`;
/** "Songs": opens one of your lists to see its songs and leave some out. */
const songsButton = (x) => `<button type="button" class="btn btn-small btn-ghost songs-btn" ${listAttrs(x)} aria-label="Songs in ${esc(x.name)}: leave some out" title="See the songs, leave some out">Songs</button>`;

/** What each player is up to in the lobby. */
function playerState(p, r) {
  if (!p.connected) return '<span class="state away">Reconnecting…</span>';
  if (p.id === r.hostId) return '<span class="state host">Host</span>';
  if (p.ready) return '<span class="state ready">✓ Ready</span>';
  if (!hasMusic(p)) return '<span class="state adding">Adding music</span>';
  return '<span class="state">Not ready</span>';
}

// ---- tonight's scoreboard: every game's points add up until the host ends the night ----

function nightBoard(standings) {
  // Same points and wins: same place (a tie at the top is two crowns).
  const ranks = [];
  standings.forEach((t, i) => {
    const prev = standings[i - 1];
    ranks.push(prev && prev.points === t.points && prev.wins === t.wins ? ranks[i - 1] : i + 1);
  });
  return `<ol class="night-list">${standings.map((t, i) => `
    <li class="night-row ${t.id === S.room?.you ? 'me' : ''} ${t.here === false ? 'gone' : ''}" style="--pc:${colorOf(t.id)}">
      <span class="nr">${ranks[i] === 1 ? '<span aria-label="First">👑</span>' : ranks[i]}</span>${avatar(t, 'sm')}
      <span class="nn">${esc(t.name)}<small class="muted">${[t.wins ? `🏆 ${plural(t.wins, 'win')}` : '', plural(t.games, 'game')].filter(Boolean).join(' · ')}</small></span>
      <span class="np">${fmt(t.points)}<small class="muted"> pts</small></span>
    </li>`).join('')}</ol>`;
}

/**
 * A button that asks once more: the first click sets S[flag] for 5 s (the button reads "Sure?"),
 * then calls afterAsk; a second click in that time returns true.
 */
function confirmTwice(flag, afterAsk) {
  clearTimeout(S[`${flag}Timer`]);
  if (S[flag]) {
    S[flag] = false;
    return true;
  }
  S[flag] = true;
  S[`${flag}Timer`] = setTimeout(() => { S[flag] = false; render(); }, 5000);
  render();
  afterAsk?.();
  return false;
}

/** Host only: ends the night (asks once more first: it starts the scoreboard again from zero). */
function endNightButton() {
  if (!isHost() || !S.room?.night) return '';
  return `<button class="btn btn-small night-end ${S.confirmNight ? 'confirm' : ''}" data-action="end-night">${S.confirmNight ? 'Sure? Click again to crown the champion' : '👑 End the night'}</button>`;
}

function nightCard(r) {
  if (!r.night) return '';
  return `<section class="night" aria-label="Tonight’s scoreboard">
    <div class="row"><h2 class="h3">Tonight</h2><span class="spacer"></span><span class="small muted">${plural(r.night.games, 'game')}, points added up</span></div>
    ${nightBoard(r.night.standings)}
    ${endNightButton()}
  </section>`;
}

// The champion, shown to everyone once when the host ends the night, in its own layer.
const $night = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'night-root' }));
function renderNightResult() {
  const res = S.room?.nightResult;
  const key = res && `${S.room.code}:${res.id}`;
  if (key && !S.nightSeen?.has(key) && !S.nightOpen) {
    (S.nightSeen ||= new Set()).add(key);
    // Joined after the night ended: nothing to celebrate.
    if (S.nightJoinedAt && S.nightJoinedAt === key) return;
    S.nightOpen = res;
    const top = res.standings[0];
    const champs = res.standings.filter((t) => t.points === top.points && t.wins === top.wins);
    $night.innerHTML = `<div class="panel-backdrop" data-action="close-night"></div>
      <section class="panel night-panel" role="dialog" aria-modal="true" aria-labelledby="night-title">
        <div class="label">${champs.length > 1 ? 'Champions of the night' : 'Champion of the night'} · ${plural(res.games, 'game')}</div>
        <div class="champs">${champs.map((c) => `<div class="champ" style="--pc:${colorOf(c.id)}"><span class="crown" aria-hidden="true">👑</span>${avatar(c)}
          <h2 id="night-title">${esc(c.name)}${c.id === S.room.you ? ' <span class="badge you">You</span>' : ''}</h2>
          <p class="muted">${fmt(c.points)} points · won ${c.wins} of ${plural(c.games, 'game')}</p></div>`).join('')}</div>
        ${nightBoard(res.standings)}
        ${bestOfView(res.bestOf, true, 'Best of the night')}
        <footer class="row"><span class="spacer"></span><button class="btn btn-primary" id="night-close" data-action="close-night">Close</button></footer>
      </section>`;
    document.body.classList.add('panel-open');
    document.getElementById('night-close')?.focus();
    confetti({ rain: true, count: 220 });
    announce(`The night is over. ${champs.map((c) => c.name).join(' and ')} ${champs.length > 1 ? 'are' : 'is'} the champion${champs.length > 1 ? 's' : ''} with ${top.points} points.`);
  }
}
function closeNightResult() {
  S.nightOpen = null;
  $night.innerHTML = '';
  if (!S.panel) document.body.classList.remove('panel-open');
}

function viewLobby() {
  const r = S.room;
  const me = myPlayer();
  const host = isHost();
  const hostName = r.players.find((p) => p.id === r.hostId)?.name || 'the host';
  const here = r.players.filter((p) => p.connected);
  const others = here.filter((p) => p.id !== r.hostId);
  const readyCount = others.filter((p) => p.ready).length;
  return `
  ${appBar()}
  ${r.notice ? `<div class="notice" style="margin-bottom:16px">${esc(r.notice)}</div>` : ''}
  ${hostBanner()}
  ${pauseBanner(r)}
  <h1 class="sr-only">Room ${esc(r.code)}: lobby</h1>
  <div class="lobby">
    <div class="lobby-side">
    <aside class="card glass players-card">
      <div class="row"><h2 class="h3">Players</h2><span class="spacer"></span>
        <span class="small muted">${others.length ? `${readyCount} of ${others.length} ready` : 'Just you so far'}</span></div>
      <ul class="player-list">
        ${r.players.map((p) => `
          <li class="player ${p.connected ? '' : 'offline'} ${isNew(`p${r.code}`, p.id) ? 'pop' : ''}" style="--pc:${colorOf(p.id)}">
            ${avatar(p)}
            <div class="meta">
              <div class="name">${esc(p.name)}${p.id === r.you ? ' <span class="badge you">You</span>' : ''}</div>
              <div class="src">${p.connected ? esc(sourceSummary(p)) : 'Reconnecting…'}${p.audio === 'spotify' || p.audio === 'deezer' ? ' · <span class="full-mark" title="Hears the full songs">full songs</span>' : ''}</div>
              ${p.connected ? playerLists(p) : ''}
              ${p.known ? `<div class="src known" title="Songs of ${esc(p.name)}’s library read so far, to show who has each song">🔎 ${fmt(p.known)} songs of their library known</div>` : ''}
            </div>
            ${playerState(p, r)}
            ${kickButton(p)}
          </li>`).join('')}
      </ul>
      <button class="btn btn-small invite-btn" data-action="copy-link">Copy invite link</button>
      ${nightCard(r)}
    </aside>
    <section class="card glass chat-card" aria-label="Chat"><div id="chat-slot"></div></section>
    </div>
    <div class="lobby-main">
      ${musicCard(me)}
      ${settingsCard(r, host)}
    </div>
  </div>
  ${lobbyActions(r, host, hostName, here)}`;
}

/** Host: "Start game", once everyone else said they're ready. Others: their own Ready button. */
function lobbyActions(r, host, hostName, here) {
  const waiting = here.filter((p) => p.id !== r.hostId && !p.ready);
  if (host) {
    const stillAdding = waiting.some((p) => !hasMusic(p));
    const status = here.length < 2
      ? 'Share the room code to invite friends. <span class="muted">Or play solo to warm up.</span>'
      : waiting.length
        ? `Waiting for ${waiting.map((p) => esc(p.name)).join(', ')}${stillAdding ? ' <span class="muted">· still adding music</span>' : ' <span class="muted">· not ready yet</span>'}`
        : 'Everyone is ready!';
    return actionBar(status, `<button class="btn btn-big ${waiting.length ? 'btn-wait' : 'btn-primary btn-glow'}" data-action="start" ${waiting.length ? 'aria-disabled="true"' : ''}>▶ Start game</button>`);
  }
  const me = here.find((p) => p.id === r.you);
  const ready = !!me?.ready;
  const others = waiting.filter((p) => p.id !== r.you).length;
  const status = ready
    ? (others ? `Waiting for ${plural(others, 'more player')} <span class="muted">· then ${esc(hostName)} starts · tap to undo</span>` : `Everyone is ready <span class="muted">· waiting for ${esc(hostName)} to start · tap to undo</span>`)
    : `<span class="muted">${esc(hostName)} starts the game once everyone is ready</span>`;
  return actionBar(status, `<button class="btn btn-big ${ready ? 'btn-ready on' : 'btn-primary btn-glow'}" data-action="ready" data-value="${!ready}" aria-pressed="${ready}">${ready ? '✓ Ready' : 'I’m ready'}</button>`);
}

const clipListeners = (r) => r.players.filter((p) => p.connected && p.audio !== 'spotify' && p.audio !== 'deezer');

/** One line on top of "Your music": full songs or clips, why, and what to do for full songs. */
function hearLine() {
  const r = S.room;
  const sp = S.me?.spotify;
  const line = (text, { good = false, button = '' } = {}) => `<div class="hear ${good ? 'good' : ''}"><span aria-hidden="true">🎧</span><span class="spacer">${text}</span>${button}</div>`;
  const relogin = `<a class="btn btn-spotify btn-small" href="${loginHref()}">Reconnect Spotify</a>`;
  const via = SP.ready ? 'Spotify' : DZ.ready ? 'your Deezer tab' : null;
  if (via) {
    const others = clipListeners(r).filter((p) => p.id !== r.you).map((p) => p.name);
    if (SP.ready && r.spotifyPausedUntil > now()) return line('Spotify is on a break (see above), so everyone hears 30-second clips.');
    if (r.settings.speed) return line('You’re set for full songs. This speed round uses clips.');
    if (others.length) return line(`You’re set for full songs, but ${esc(others.join(', '))} can only hear clips, so everyone hears clips.`);
    return line(`You’ll hear full songs through ${via}.`, { good: true });
  }
  if (sp && SP.status === 'loading') return line('Starting the Spotify player…');
  if (sp && SP.status === 'phone') return line('Full songs may work on this phone. Try it: you’ll hear 2 seconds of a song.', { button: '<button class="btn btn-small" data-action="phone-full">Try full songs</button>' });
  if (sp && SP.status === 'testing') return line('Trying a full song on this phone…');
  const more = `<button class="btn btn-small btn-ghost" data-action="get-full" aria-expanded="${!!S.getFull}">Get full songs</button>`;
  if (sp && !sp.streaming) return line('You’ll hear 30-second clips. Reconnect Spotify once to allow full songs.', { button: relogin });
  if (sp && SP.error) {
    const again = IS_MOBILE && SP.deviceId ? '<button class="btn btn-small" data-action="phone-full">Try again</button>' : '';
    return line(esc(SP.error), { button: /reconnect/i.test(SP.error) ? relogin : again });
  }
  const waysOut = [];
  if (!sp && S.me?.spotifyConfigured) waysOut.push(`<div class="row"><span class="spacer"><b>With Spotify Premium</b><br><span class="muted">Log in, then you come back to this room.</span></span><a class="btn btn-spotify btn-small" href="${loginHref()}">Log in</a></div>`);
  if (!IS_MOBILE) waysOut.push('<div class="row"><span class="spacer"><b>With your Deezer account</b><br><span class="muted">Uses the Earworm browser extension.</span></span><button class="btn btn-small" data-action="full-deezer">Set it up</button></div>');
  const why = sp?.premium === false ? 'You’ll hear 30-second clips: full songs need Spotify Premium.' : 'You’ll hear 30-second clips.';
  return line(why, { button: waysOut.length ? more : '' }) + (S.getFull && waysOut.length ? `<div class="dz-full hear-ways small">${waysOut.join('')}</div>` : '');
}

const FIND_KINDS = { artist: 'Artist', album: 'Album', playlist: 'Playlist', track: 'Song' };

/** The one box to add music: search Deezer by name, or paste any Spotify or Deezer link. */
function findBox(me) {
  const F = S.find;
  const lists = new Set((me?.deezer?.picks || []).map((x) => `${x.kind || 'playlist'}:${x.id}`));
  for (const t of me?.deezer?.songs || []) lists.add(`track:${t.id}`);
  const row = (x) => {
    const key = `${x.kind}:${x.id}`;
    const on = lists.has(key);
    const busy = F.adding.has(key);
    const about = [FIND_KINDS[x.kind], x.kind === 'artist' ? 'their top songs' : x.by, x.total ? plural(x.total, 'song') : null].filter(Boolean).join(' · ');
    const does = `data-action="find-add" data-kind="${x.kind}" data-id="${esc(x.id)}" data-on="${on}"`;
    return `<div class="source-row"><div class="source ${on ? 'on' : ''}" ${does}>
        ${x.image ? `<img class="cover" src="${esc(x.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
        <span class="meta"><span class="t">${esc(x.name)}</span><span class="s">${esc(about)}</span></span>
      </div><button type="button" id="find-${x.kind}-${esc(x.id)}" class="btn btn-small find-add ${on ? 'btn-ghost' : ''}" ${does} aria-pressed="${on}" aria-label="${on ? 'Remove' : 'Add'} ${esc(x.name)} (${esc(about)})" ${busy ? 'aria-disabled="true"' : ''}>${busy ? 'Adding…' : on ? 'Added ✓' : '+ Add'}</button></div>`;
  };
  const body = F.state === 'link' ? '<p class="small muted" role="status">Reading that link…</p>'
    : F.state === 'error' ? `<p class="small muted" role="status">The search didn’t work (${esc(F.error)}). Try again in a moment.</p>`
    : F.results.length ? `<div class="source-list" data-list="find">${F.results.map(row).join('')}</div>`
    : F.state === 'loading' ? '<p class="small muted" role="status">Searching…</p>'
    : F.state === 'ready' ? `<p class="small muted" role="status">Nothing found for “${esc(F.q.trim())}”.</p>` : '';
  return `<div class="find">
      <input class="input" id="music-find" placeholder="Search music, or paste links" aria-label="Search a song, artist, album or playlist, or paste Spotify or Deezer links" value="${esc(F.q)}" autocomplete="off" spellcheck="false" enterkeyhint="search">
      ${F.q ? '<button type="button" class="find-clear" data-action="find-clear" aria-label="Clear the search" title="Clear">✕</button>' : ''}
    </div>${body}`;
}

/** Step 1: your music. A search box, then what you added, in tabs (Spotify, Deezer, Paste, Files). */
function musicCard(me) {
  const tabs = [['spotify', 'Spotify'], ['deezer', 'Deezer'], ['paste', 'Paste'], ['local', 'Files']];
  const tab = S.musicTab || (me?.spotify ? 'spotify' : 'deezer');
  const dot = { spotify: 'var(--spotify)', deezer: 'var(--deezer)', paste: '', local: '' };
  const body = tab === 'spotify' ? spotifyTab(me) : tab === 'deezer' ? deezerTab(me) : tab === 'local' ? localTab(me) : pasteTab(me);
  const done = me && hasMusic(me);
  return `<section class="card glass music-card">
    <div class="row"><span class="step ${done ? 'done' : ''}" aria-hidden="true">${done ? '✓' : '1'}</span><h2 class="h3">Your music</h2><span class="spacer"></span>
      <span class="small muted">${me ? esc(sourceSummary(me)) : ''}</span></div>
    ${hearLine()}
    ${loginProblem()}
    ${findBox(me)}
    <div class="tabs" role="tablist" aria-label="Where your music comes from">${tabs.map(([k, label]) => `
      <button role="tab" id="tab-${k}" aria-selected="${tab === k}" class="${tab === k ? 'on' : ''}" data-action="music-tab" data-tab="${k}">${dot[k] ? `<i style="background:${dot[k]}"></i>` : ''}${label}</button>`).join('')}</div>
    <div class="tab-body" role="tabpanel" aria-labelledby="tab-${tab}">${body}</div>
  </section>`;
}

/**
 * The Spotify tab without a login. Spotify lets only a few people log in, but one of them in the
 * room is enough to read everyone's playlist links: so the links come first, the login after.
 */
function spotifyByLink(me) {
  const loggedIn = S.room.players.filter((p) => p.spotify && p.connected);
  const reader = loggedIn.find((p) => p.id === S.room.hostId) || loggedIn[0];
  const host = S.me?.host;
  const links = reader
    ? `<b>Bring your playlists, no login needed</b>
      <ol class="link-steps">
        <li><span class="step" aria-hidden="true">1</span><span>In Spotify, open one of your playlists: <b>•••</b> → <b>Share</b> → <b>Copy link to playlist</b>.</span></li>
        <li><span class="step" aria-hidden="true">2</span><span>Paste it in the box above. Several links at once work too.</span></li>
      </ol>
      <div class="link-state row small"><span class="yes" aria-hidden="true">✓</span><span class="spacer"><b>${esc(reader.name)}</b> is logged in to Spotify, so your links work.</span></div>
      <p class="small muted" style="margin:8px 0 0">Public playlists that people made. Not Liked Songs, nor the ones made by Spotify.</p>`
    : `<b>Bring your playlists</b>
      <div class="link-state row wrap small" style="margin-top:10px"><span class="spacer"><b>Nobody here is logged in to Spotify yet</b>, so playlist links can’t be read. ${host ? 'Log in below' : 'Ask the host to log in'}, or use Deezer: its profile link brings all your public playlists at once.</span>
        <button class="btn btn-small" data-action="music-tab" data-tab="deezer">Use Deezer</button></div>`;
  return `${links}
    ${spotLinks(me)}
    <div class="link-login row wrap"><span class="spacer small">${host ? '<b>Your own account:</b> <span class="muted">log in for your Liked Songs, all your playlists, and full songs with Premium.</span>' : '<b>On the host’s list?</b> <span class="muted">Log in for your Liked Songs, and full songs with Premium (5 friends at most).</span>'}</span>
      <a class="btn btn-spotify btn-small" href="${loginHref()}" aria-label="Log in with Spotify">${spotifyIcon()} Log in</a></div>`;
}

/** Spotify playlists added by link (with or without a Spotify login). A click takes one away. */
function spotLinks(me) {
  const lists = me?.spotLists || [];
  if (!lists.length) return '';
  return `<p class="small muted" style="margin:12px 0 0">Added by link</p>
    <div class="source-list" data-list="links">${lists.map((x) => `<div class="source-row">
      <button type="button" role="checkbox" aria-checked="true" id="spl-${esc(x.id)}" class="source on" data-action="spotlist-remove" data-id="${esc(x.id)}" title="Remove">
        ${x.image ? `<img class="cover" src="${esc(x.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
        <span class="meta"><span class="t">${esc(x.name)}</span><span class="s">${fmt(x.total)} songs</span></span>
        <span class="check" aria-hidden="true"></span>
      </button>${songsButton({ source: 'spotify', id: x.id, name: x.name, image: x.image })}</div>`).join('')}</div>`;
}

function spotifyTab(me) {
  if (!me?.spotify) {
    if (!S.me?.spotifyConfigured) return `<p class="muted small">Spotify isn’t set up on this game yet. Use Deezer or the Top Charts.</p>`;
    return spotifyByLink(me);
  }
  const src = me.sources;
  const lib = S.library;
  if (S.libraryState === 'loading' || S.libraryState === 'idle') return '<p class="muted small">Loading your library…</p>';
  if (S.libraryState === 'error') return `<div class="notice">Couldn’t load your Spotify library${S.libraryError ? ` (${esc(S.libraryError)})` : ''}. <button class="btn btn-small" data-action="reload-library">Retry</button></div>`;
  const f = S.filter.trim().toLowerCase();
  const pls = lib.playlists.filter((p) => !f || p.name.toLowerCase().includes(f) || p.owner.toLowerCase().includes(f));
  const selected = new Set(src.playlists.map((p) => p.id));
  return `${refreshRow('spotify', 'Made a new playlist on Spotify?')}
    ${lib.playlists.length > 8 ? `<input class="input" id="filter" placeholder="Search your playlists" aria-label="Search your playlists" value="${esc(S.filter)}" style="margin-top:4px">` : ''}
    <div class="source-list" data-list="tab">
      ${!f ? `<div class="source-row"><button type="button" role="checkbox" aria-checked="${src.liked}" id="src-liked" class="source ${src.liked ? 'on' : ''}" data-action="toggle-liked">
        <span class="cover liked" aria-hidden="true">♥</span>
        <span class="meta"><span class="t">Liked Songs</span><span class="s">${lib.likedTotal == null ? 'Your saved tracks' : `${fmt(lib.likedTotal)} songs`}</span></span>
        <span class="check" aria-hidden="true"></span>
      </button>${songsButton({ source: 'spotify', id: 'liked', name: 'Liked Songs' })}</div>` : ''}
      ${pls.map((p) => `<div class="source-row">
        <button type="button" role="checkbox" aria-checked="${selected.has(p.id)}" id="src-${esc(p.id)}" class="source ${selected.has(p.id) ? 'on' : ''}" data-action="toggle-playlist" data-id="${esc(p.id)}">
          ${p.image ? `<img class="cover" src="${esc(p.image)}" alt="" loading="lazy">` : `<span class="cover" aria-hidden="true">♫</span>`}
          <span class="meta"><span class="t">${esc(p.name)}</span><span class="s">${p.total == null ? '' : `${fmt(p.total)} songs · `}${esc(p.owner)}</span></span>
          <span class="check" aria-hidden="true"></span>
        </button>${songsButton({ source: 'spotify', id: p.id, name: p.name, image: p.image })}</div>`).join('')}
      ${!pls.length && f ? `<p class="muted small">No playlist matches “${esc(S.filter)}”.</p>` : ''}
      ${!lib.playlists.length ? `<p class="muted small">No playlists found on your account.</p>` : ''}
    </div>
    ${spotLinks(me)}`;
}

/** ↻ Read the player's Spotify playlists or Deezer lists again (made a playlist since?). */
function refreshButton(source) {
  const busy = S.refreshing === source;
  const name = source === 'spotify' ? 'Spotify playlists' : 'Deezer lists';
  return `<button class="btn btn-small btn-ghost refresh-btn" data-action="refresh-music" data-source="${source}" ${busy ? 'aria-disabled="true"' : ''} title="Load your ${name} again" aria-label="Refresh your ${name}">${busy ? '↻ Refreshing…' : '↻ Refresh'}</button>`;
}
const refreshRow = (source, hint) => `<div class="row refresh-row"><span class="small muted spacer">${hint}</span>${refreshButton(source)}</div>`;

/** Spotify: the playlists again, and the picked ones updated (new size, renamed, or gone). */
async function refreshSpotify() {
  const known = new Set((S.library?.playlists || []).map((p) => p.id));
  const res = await fetch('/api/library').catch(() => null);
  const body = await res?.json().catch(() => null);
  if (!res?.ok || !body?.playlists) {
    if (res?.status === 401) {
      S.me.spotify = null;
      return toast('Your Spotify session expired, connect again.');
    }
    return toast(`Couldn’t refresh your Spotify playlists${body?.error ? ` (${body.error})` : ''}.`, 6000);
  }
  S.library = body;
  S.libraryState = 'ready';
  const me = myPlayer();
  if (me?.sources) {
    const byId = new Map(body.playlists.map((p) => [p.id, p]));
    const playlists = me.sources.playlists.filter((p) => byId.has(p.id)).map((p) => {
      const x = byId.get(p.id);
      return { id: x.id, name: x.name, total: x.total || 0, image: x.image || null };
    });
    const next = { ...me.sources, playlists, likedTotal: body.likedTotal ?? me.sources.likedTotal };
    if (JSON.stringify(next) !== JSON.stringify(me.sources)) emitSources(next);
  }
  const added = body.playlists.filter((p) => !known.has(p.id)).length;
  toast(added ? `${plural(added, 'new playlist')} from Spotify` : 'Your Spotify playlists are up to date');
}

/** Deezer: the profile's lists again (new playlists), and the picked ones updated. */
function refreshDeezer() {
  return new Promise((resolve) => {
    socket.timeout(30000).emit('deezer:refresh', {}, (err, res) => {
      if (err || !res?.ok) toast(res?.error || 'Deezer didn’t answer. Try again in a moment.', 6000);
      else {
        const parts = [res.added ? plural(res.added, 'new list') : null, res.removed ? `${plural(res.removed, 'list')} gone from Deezer` : null].filter(Boolean);
        toast(parts.length ? `Deezer: ${parts.join(', ')}` : 'Your Deezer lists are up to date');
      }
      resolve();
    });
  });
}

/** Deezer: public profile (Loved tracks + playlists), and what was added by search or link. No login. */
function deezerTab(me) {
  const d = me?.deezer;
  const keyOf = (x) => `${x.kind || 'playlist'}:${x.id}`; // a playlist and an album can have the same number
  const picked = new Set((d?.picks || []).map(keyOf));
  const fromProfile = new Set((d?.available || []).map(keyOf));
  const extra = (d?.picks || []).filter((x) => !fromProfile.has(keyOf(x))); // playlists, albums, artists added by search or link
  const songs = d?.songs || [];
  const songRow = (t) => `<div class="source-row">
    <button type="button" role="checkbox" aria-checked="true" id="dz-track-${esc(t.id)}" class="source on" data-action="deezer-toggle" data-kind="track" data-id="${esc(t.id)}" title="Remove">
      ${t.image ? `<img class="cover" src="${esc(t.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
      <span class="meta"><span class="t">${esc(t.title)}</span><span class="s">Song · ${esc(t.artist)}</span></span>
      <span class="check" aria-hidden="true"></span>
    </button></div>`;
  const row = (x) => `<div class="source-row">
    <button type="button" role="checkbox" aria-checked="${picked.has(keyOf(x))}" id="dz-${esc(x.kind || 'playlist')}-${esc(x.id)}" class="source ${picked.has(keyOf(x)) ? 'on' : ''}" data-action="deezer-toggle" data-kind="${esc(x.kind || 'playlist')}" data-id="${esc(x.id)}">
      ${x.loved ? '<span class="cover dz-loved" aria-hidden="true">♥</span>' : x.image ? `<img class="cover" src="${esc(x.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
      <span class="meta"><span class="t">${esc(x.name)}</span><span class="s">${fmt(x.total)} songs${x.kind === 'album' ? ' · album' : x.kind === 'artist' ? ' · artist' : ''}</span></span>
      <span class="check" aria-hidden="true"></span>
    </button>${songsButton({ source: 'deezer', kind: x.kind || 'playlist', id: x.id, name: x.name, image: x.loved ? null : x.image })}</div>`;
  return `${d?.profile ? `<div class="dz-profile">
        ${d.profile.image ? `<img class="avatar" src="${esc(d.profile.image)}" alt="">` : ''}
        <span class="spacer"><span class="small muted">Deezer profile</span><b style="display:block">${esc(d.profile.name)}</b></span>
        ${refreshButton('deezer')}
        <button class="btn btn-small btn-ghost" data-action="deezer-clear">Remove</button>
      </div>` : `<p class="muted small" style="margin:0">To bring all your Deezer playlists at once, paste your <b>Deezer profile link</b> in the box above. No login needed.
        In the Deezer app: your profile → Share → Copy link.</p>`}
    ${(d?.available?.length || extra.length || songs.length) ? `<div class="source-list" data-list="tab">${[...(d?.available || []), ...extra].map(row).join('')}${songs.map(songRow).join('')}</div>` : ''}
    ${!d?.profile && (extra.length || songs.length) ? `<div class="row" style="margin-top:8px;gap:8px">${refreshButton('deezer')}<button class="btn btn-small btn-ghost" data-action="deezer-clear">Remove all Deezer music</button></div>` : ''}
    ${S.me?.remembering && (d?.profile || extra.length || songs.length) ? '<p class="small muted" style="margin:8px 0 0">Saved for next time: on this host’s next games, your Deezer music is back by itself. “Remove” forgets it.</p>' : ''}
    ${SP.ready ? '' : deezerFullSongs()}`;
}

/** Full songs through the player's own Deezer account (the Earworm extension). Folded until needed. */
function deezerFullSongs() {
  if (IS_MOBILE) return '';
  const box = (body) => `<div class="dz-full">${body}</div>`;
  if (!DZ.ext) {
    if (!S.dzHelp) return `<button class="fold" data-action="dz-help" aria-expanded="false"><span>🎧 <b>Full songs</b> with the Earworm extension</span></button>`;
    return box(`<button class="fold open" data-action="dz-help" aria-expanded="true"><span>🎧 <b>Full songs</b> with the Earworm extension</span></button>
      <p class="small muted">Deezer only lets other sites play 30-second clips. With the Earworm extension, the songs play in full in your own deezer.com tab, in sync with everyone.</p>
      <ol class="small muted">
        <li><a href="${DEEZER_EXTENSION}" target="_blank" rel="noopener">Download the extension</a> and unzip it.</li>
        <li>In Chrome, Edge or Brave, open <code>chrome://extensions</code> (<code>edge://</code>, <code>brave://</code>), turn on <b>Developer mode</b>, click <b>Load unpacked</b> and pick the unzipped folder.</li>
        <li>Reload this page.</li>
      </ol>`);
  }
  const stop = '<button class="btn btn-small btn-ghost" data-action="deezer-full-off">Stop</button>';
  const retry = '<button class="btn btn-small" data-action="deezer-full-on">Try again</button>';
  if (DZ.status === 'ready') {
    return box(`<div class="row"><b class="spacer" style="color:var(--deezer)">🎧 Full songs play in your Deezer tab.</b>${stop}</div>
      <p class="small muted">Keep the deezer.com tab open, and don’t peek: it shows the song.</p>`);
  }
  if (DZ.status === 'connecting') return box('<p class="small muted">Connecting to Deezer… (a deezer.com tab opens, pinned, if none is open)</p>');
  if (DZ.status === 'limited' || DZ.status === 'error') return box(`<div class="row"><span class="small spacer">${esc(DZ.error)}</span>${retry}${stop}</div>`);
  return box(`<div class="row"><span class="small spacer"><b>🎧 Full songs with your Deezer account</b><br><span class="muted">Plays the songs in your deezer.com tab (you need to be logged in there).</span></span>
    <button class="btn btn-small" data-action="deezer-full-on">Turn on</button></div>`);
}

/** Songs added by copy-paste from the Spotify app (for players without a Spotify login). */
function pasteTab(me) {
  if (!S.me?.spotifyConfigured) return `<p class="muted small">Spotify isn’t set up on this game yet, so pasting songs doesn’t work. Use Deezer or the Top Charts.</p>`;
  const p = me?.pasted;
  const status = !p ? '' : {
    pending: 'Looking up your songs…',
    loading: 'Looking up your songs…',
    waiting: 'Looking up your songs…',
    ready: `${plural(p.count, 'song')} in the blend`,
    error: `Couldn’t look these songs up (${p.reason || 'unknown reason'}). Try pasting them again.`,
  }[p.status];
  return `<p class="muted small" style="margin:0 0 10px">Add your liked songs or any playlist by copy-paste:</p>
    <ol class="steps">
      <li>Open the <b>Spotify app on a computer</b> (or <a href="https://open.spotify.com/collection/tracks" target="_blank" rel="noopener">open.spotify.com</a>).</li>
      <li>Go to <b>Liked Songs</b> or a playlist and click any song.</li>
      <li>Press <kbd>Ctrl</kbd> + <kbd>A</kbd> then <kbd>Ctrl</kbd> + <kbd>C</kbd> (<kbd>⌘</kbd> on a Mac).</li>
      <li>Paste here:</li>
    </ol>
    <textarea class="input paste" id="paste" rows="3" placeholder="Paste here (Ctrl + V)" aria-label="Paste your Spotify songs here">${esc(S.pasteDraft || '')}</textarea>
    ${p ? `<div class="paste-status ${esc(p.status)}" role="status">
        ${p.image ? `<img src="${esc(p.image)}" alt="">` : `<span class="ph" aria-hidden="true">${p.status === 'ready' ? '✓' : '…'}</span>`}
        <span class="spacer">${esc(status)}</span>
        ${p.status === 'ready' ? songsButton({ source: 'pasted', name: 'Pasted songs', image: p.image }) : ''}
        <button class="btn btn-small btn-ghost" data-action="paste-clear">Remove</button>
      </div>` : ''}
    <p class="small muted" style="margin:10px 0 0">Paste several times to add more playlists. Phones can’t copy whole lists, so use a computer.</p>`;
}

/** Songs from files that the host's computer keeps under this name: asked again when the name or the list changes. */
function savedFiles(me) {
  const asked = `${S.room?.code}|${me?.name}|${me?.local?.count || 0}`;
  if (S.savedFiles?.asked !== asked) {
    S.savedFiles = { asked, count: S.savedFiles?.count || 0, lastUsed: S.savedFiles?.lastUsed };
    socket.timeout(8000).emit('local:saved', {}, (err, res) => {
      if (S.savedFiles.asked !== asked) return; // asked again since
      const count = (!err && res?.ok && res.count) || 0;
      const changed = count !== S.savedFiles.count;
      Object.assign(S.savedFiles, { count, lastUsed: res?.lastUsed });
      if (changed) render();
    });
  }
  const { count, lastUsed } = S.savedFiles;
  if (!count || LOCAL.job) return '';
  const day = lastUsed ? new Date(lastUsed).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : null;
  return `<div class="local-saved row wrap"><span class="spacer small"><b>${plural(count, 'song')}</b> saved here under your name${day ? `, last used ${day}` : ''}</span>
      <button class="btn btn-small" data-action="local-bring">Bring back my songs</button></div>`;
}

/** Songs from files on this device: each one's clip is cut here and sent to the game. */
function localTab(me) {
  const L = me?.local;
  const job = LOCAL.job;
  const folders = 'webkitdirectory' in document.createElement('input');
  const songs = L?.songs || [];
  const shown = S.localAll ? songs : songs.slice(0, 8);
  return `<div class="local-drop" data-drop="local">
      <p class="muted small" style="margin:0 0 10px">Music videos (.mp4) and songs (.m4a, .mp3…) from this device. Only a 30-second clip of each is sent to the game, not the whole file.</p>
      <div class="row wrap" style="gap:8px">
        <button class="btn btn-small" data-action="local-pick">Choose files</button>
        ${folders ? '<button class="btn btn-small btn-ghost" data-action="local-folder">Choose a folder</button>' : ''}
        <span class="small muted">or drop them here</span>
      </div>
    </div>
    ${savedFiles(me)}
    ${job ? `<div class="local-progress" role="status">
        <div class="row"><span class="spacer small">Adding ${Math.min(job.done + 1, job.total)} of ${job.total}${job.current ? ` · <span class="muted">${esc(job.current)}</span>` : ''}</span>
          <button class="btn btn-small btn-ghost" data-action="local-stop">Stop</button></div>
        <div class="bar"><i style="width:${Math.round((100 * job.done) / job.total)}%"></i></div>
      </div>` : ''}
    ${LOCAL.skipped.length ? `<details class="local-skipped small"><summary>${plural(LOCAL.skipped.length, 'file')} skipped</summary>
        <ul>${LOCAL.skipped.map((x) => `<li><b>${esc(x.name)}</b>: ${esc(x.why)}</li>`).join('')}</ul></details>` : ''}
    ${songs.length ? `<div class="row" style="margin:12px 0 6px"><span class="spacer small">${plural(songs.length, 'song')} in the blend</span>
        <button class="btn btn-small btn-ghost" data-action="local-clear">Remove all</button></div>
      <p class="small muted" style="margin:0 0 8px">${KEEP_HELP}</p>
      <ul class="local-list">${shown.map((t) => `<li>
          ${t.image ? `<img class="cover" src="${esc(t.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
          <span class="meta"><span class="t">${esc(t.title)}</span><span class="s">${esc(t.artist)}</span></span>
          ${keepButton(t.key, t.keep, t.title)}
          <button class="btn btn-small btn-ghost" data-action="local-remove" data-key="${esc(t.key)}" aria-label="Remove ${esc(t.title)}" title="Remove">✕</button>
        </li>`).join('')}</ul>
      ${songs.length > 8 ? `<button class="btn btn-small btn-ghost" data-action="local-all">${S.localAll ? 'Show fewer' : `Show all ${songs.length}`}</button>` : ''}` : ''}`;
}

// ---------------------------------------------------------------- a list's songs: leave some out
// Its own layer, drawn only when it changes (the lobby is redrawn whenever anyone does anything,
// which would reset the list's scroll and the filter box).
const $panel = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'panel-root' }));
let panelOpener = null;

function openList(src, opener) {
  panelOpener = opener ? { action: opener.dataset.action, source: opener.dataset.source, id: opener.dataset.id } : null;
  S.panel = { ...src, songs: [], next: 0, total: null, loading: false, error: null, filter: '', changed: new Map(), kept: new Map() };
  renderPanel();
  loadListPage();
}

function closeList() {
  S.panel = null;
  renderPanel();
  // Back to the button that opened it (redrawn since, so found again).
  const o = panelOpener;
  if (o) document.querySelector(`[data-action="open-list"][data-source="${CSS.escape(o.source)}"][data-id="${CSS.escape(o.id || '')}"]`)?.focus();
}

async function loadListPage() {
  const P = S.panel;
  if (!P || P.loading || P.next == null) return;
  P.loading = true;
  P.error = null;
  renderPanel();
  const q = new URLSearchParams({ source: P.source, id: P.id || '', kind: P.kind || '', offset: P.next });
  try {
    const res = await fetch(`/api/list-songs?${q}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `error ${res.status}`);
    if (S.panel !== P) return;
    const seen = new Set(P.songs.map((t) => t.key));
    P.songs.push(...body.songs.filter((t) => !seen.has(t.key) && seen.add(t.key)));
    P.next = body.next;
    P.total = body.total;
  } catch (e) {
    if (S.panel === P) P.error = e.message;
  } finally {
    if (S.panel === P) {
      P.loading = false;
      renderPanel();
    }
  }
}

const KEEP_HELP = '🔁 = can come up again, even if you just heard it.';
const songKept = (P, t) => (P.kept.has(t.key) ? P.kept.get(t.key) : t.keep);

/** 🔁 on a song: it stays in the draw even right after it was heard. */
function keepButton(key, on, title) {
  return `<button type="button" class="keep-btn ${on ? 'on' : ''}" data-action="keep-song" data-key="${esc(key)}" aria-pressed="${!!on}" aria-label="${esc(title)}: can come up again even if you just heard it" title="Can come up again, even if you just heard it">🔁</button>`;
}

const songOut = (P, t) => (P.changed.has(t.key) ? P.changed.get(t.key) : t.out);

function panelCount(P) {
  const out = P.songs.filter((t) => songOut(P, t)).length;
  const kept = P.songs.filter((t) => songKept(P, t) && !songOut(P, t)).length;
  const shown = P.total == null ? '' : P.songs.length < P.total ? `${fmt(P.songs.length)} of ${fmt(P.total)} songs loaded` : plural(P.total, 'song');
  return [shown, out ? `${plural(out, 'song')} left out` : '', kept ? `${fmt(kept)} can come back` : ''].filter(Boolean).join(' · ');
}

/** The songs on screen: the ones loaded, narrowed by the find box. */
function panelShown(P) {
  const f = P.filter.trim().toLowerCase();
  return f ? P.songs.filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(f)) : P.songs;
}

function panelRows(P) {
  const list = panelShown(P);
  if (!list.length) return P.songs.length ? `<li class="muted small">No loaded song matches “${esc(P.filter)}”.</li>` : '';
  return list.map((t) => {
    const out = songOut(P, t);
    return `<li class="song-line"><button type="button" role="checkbox" aria-checked="${!out}" class="song-row ${out ? 'out' : ''}" data-action="toggle-song" data-key="${esc(t.key)}">
      ${t.image ? `<img class="cover" src="${esc(t.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
      <span class="meta"><span class="t">${esc(t.title)}</span><span class="s">${esc(t.artist)}${t.unplayable ? ' · <span class="unplayable">greyed out on Spotify</span>' : ''}</span></span>
      <span class="check" aria-hidden="true"></span>
    </button>${keepButton(t.key, songKept(P, t), t.title)}</li>`;
  }).join('');
}

function panelFooter(P) {
  const shown = panelShown(P);
  const ticked = shown.filter((t) => !songOut(P, t)).length;
  const out = shown.length - ticked;
  // What "all" means: the songs found by the find box, or every song loaded (more may follow).
  const which = P.filter.trim() ? (n) => `these ${n}` : P.next != null ? (n) => `the ${n} loaded` : (n) => `all ${n}`;
  return `${P.loading ? '<span class="small muted spacer">Loading songs…</span>'
      : P.error ? `<span class="small spacer">Couldn’t load the songs (${esc(P.error)}).</span><button class="btn btn-small" data-action="more-songs">Try again</button>`
      : P.next != null ? '<span class="spacer"></span><button class="btn btn-small" data-action="more-songs">Load more songs</button>'
      : '<span class="spacer"></span>'}
    ${ticked ? `<button class="btn btn-small btn-ghost" data-action="untick-all">Untick ${which(ticked)}</button>` : ''}
    ${out ? `<button class="btn btn-small btn-ghost" data-action="tick-all">Tick ${which(out)}</button>` : ''}
    <button class="btn btn-small btn-primary" data-action="close-list">Done</button>`;
}

function renderPanel() {
  const P = S.panel;
  document.body.classList.toggle('panel-open', !!P);
  if (!P) {
    $panel.innerHTML = '';
    return;
  }
  const top = $panel.querySelector('.panel-list')?.scrollTop || 0;
  const first = !$panel.firstElementChild;
  // Keep the keyboard where it was across the redraw (same button, same song, the find box).
  const had = $panel.contains(document.activeElement) ? document.activeElement : null;
  const again = had && (had.id ? `#${CSS.escape(had.id)}` : had.dataset.key ? `[data-action="${had.dataset.action}"][data-key="${CSS.escape(had.dataset.key)}"]` : had.dataset.action ? `[data-action="${had.dataset.action}"]` : null);
  const via = P.source === 'deezer' ? 'Deezer' : 'Spotify';
  $panel.innerHTML = `<div class="panel-backdrop" data-action="close-list"></div>
    <section class="panel glass" role="dialog" aria-modal="true" aria-labelledby="panel-title">
      <header class="row">
        ${P.image ? `<img class="panel-cover" src="${esc(P.image)}" alt="">` : ''}
        <div class="spacer" style="min-width:0"><h2 class="h3" id="panel-title">${esc(P.name)}</h2><p class="small muted" id="panel-count" aria-live="polite">${panelCount(P)}</p></div>
        <button class="btn btn-small btn-ghost" data-action="close-list" aria-label="Close">✕</button>
      </header>
      <p class="small muted" style="margin:0">Untick the songs you don’t want in the game. Nothing changes on ${via}: they just won’t come up from your music.<br>${KEEP_HELP}</p>
      ${P.songs.length > 12 ? `<input class="input" id="panel-filter" placeholder="Find a song (in the songs loaded)" aria-label="Find a song" value="${esc(P.filter)}" autocomplete="off">` : ''}
      <ul class="panel-list">${panelRows(P)}</ul>
      <footer class="row wrap">${panelFooter(P)}</footer>
    </section>`;
  const list = $panel.querySelector('.panel-list');
  if (list) list.scrollTop = top;
  const back = again && $panel.querySelector(`.panel ${again}`);
  if (back) {
    back.focus({ preventScroll: true });
    if (back.id === 'panel-filter') back.setSelectionRange(back.value.length, back.value.length);
  } else if (first || had) $panel.querySelector('[aria-label="Close"]')?.focus();
}

/** Every song on screen in or out, sent in one go. */
function setShownOut(out) {
  const P = S.panel;
  if (!P) return;
  const keys = panelShown(P).filter((t) => songOut(P, t) !== out).map((t) => t.key);
  if (!keys.length) return;
  for (const k of keys) P.changed.set(k, out);
  socket.emit('song:exclude-many', { keys, out });
  renderPanel();
  announce(`${plural(keys.length, 'song')} ${out ? 'left out' : 'back in'}.`);
}

function setSongOut(key, out) {
  const P = S.panel;
  if (!P) return;
  P.changed.set(key, out);
  socket.emit('song:exclude', { key, out });
}

// The two file pickers ("Choose files", "Choose a folder") live outside the page that render()
// redraws. The lobby is redrawn whenever anything changes (someone joins, gets ready, chats…): a
// picker redrawn while its window was open got the files on a removed element, and they were lost.
document.body.appendChild(Object.assign(document.createElement('div'), {
  id: 'pickers',
  hidden: true,
  innerHTML: `<input type="file" id="local-files" multiple accept="${LOCAL_ACCEPT}"><input type="file" id="local-folder" webkitdirectory multiple>`,
}));

// Files waiting to be added, one at a time (each file is read whole to cut its clip).
const LOCAL = { queue: [], job: null, skipped: [], stop: false };

function addLocalFiles(list) {
  const files = [...list].filter(isSongFile);
  const ignored = list.length - files.length;
  if (!files.length) return toast(list.length ? 'No song or video files there.' : 'No files.');
  if (ignored) toast(`${plural(ignored, 'file')} that aren’t songs or videos left out.`);
  if (!LOCAL.job) LOCAL.skipped = [];
  LOCAL.queue.push(...files);
  if (LOCAL.job) {
    LOCAL.job.total += files.length;
    return render();
  }
  runLocalQueue();
}

async function runLocalQueue() {
  LOCAL.stop = false;
  LOCAL.job = { total: LOCAL.queue.length, done: 0, current: null, added: 0 };
  const upload = async (blob, type) => {
    const res = await fetch('/api/local/file', { method: 'POST', headers: { 'Content-Type': type }, body: blob });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) throw new Error(body.error || `the upload failed (${res.status})`);
    return body.id;
  };
  const send = (song) => new Promise((resolve) => socket.timeout(20000).emit('local:add', { songs: [song] }, (err, res) => resolve(err ? { ok: false, error: 'the game didn’t answer' } : res)));
  while (LOCAL.queue.length && !LOCAL.stop) {
    const file = LOCAL.queue.shift();
    LOCAL.job.current = file.name;
    render();
    try {
      const res = await send(await prepareSong(file, upload));
      if (!res?.ok) throw new Error(res?.error || 'not added');
      if (res.added) LOCAL.job.added++;
      else LOCAL.skipped.push({ name: file.name, why: 'already in your songs' });
    } catch (e) {
      LOCAL.skipped.push({ name: file.name, why: e.message || 'couldn’t be read' });
    }
    LOCAL.job.done++;
  }
  const { added } = LOCAL.job;
  LOCAL.queue = [];
  LOCAL.job = null;
  render();
  if (added) toast(`${plural(added, 'song')} added`);
  announce(`${plural(added, 'song')} added from your files${LOCAL.skipped.length ? `, ${LOCAL.skipped.length} skipped` : ''}.`);
}

/** Any number of rounds, typed by the host (the buttons are quick picks). */
function roundsBox(r, host) {
  const custom = !ROUND_OPTIONS.includes(r.settings.rounds);
  const typing = document.activeElement?.id === 'set-rounds-custom' && S.roundsDraft != null;
  const value = typing ? S.roundsDraft : custom ? r.settings.rounds : '';
  return `<input type="number" id="set-rounds-custom" class="rounds-custom ${custom ? 'on' : ''}" min="1" max="${MAX_ROUNDS}" step="1" inputmode="numeric"
    value="${esc(String(value))}" placeholder="…" ${host ? '' : 'disabled'} aria-label="Other number of songs, 1 to ${MAX_ROUNDS}" title="Any number from 1 to ${MAX_ROUNDS}">`;
}

let roundsTimer = null;
function submitRounds(text) {
  clearTimeout(roundsTimer);
  if (String(text).trim() === '') return;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ROUNDS) return toast(`Pick a number of songs from 1 to ${MAX_ROUNDS}.`);
  if (n !== S.room?.settings.rounds) socket.emit('settings:set', { rounds: n });
}

const START_LABEL = { intro: 'From the start', middle: 'Mid-song', random: 'Random' };
const COMMON_LABEL = { mix: 'Saved for last', first: 'A few first', only: 'Only those' };

// Someone hasn't enough songs for their share of the rounds.
const RUN_OUT_LABEL = { fill: 'Others play more', stop: 'Stop there', loop: 'Loop them' };

/** Step 2: the game settings (the host changes them; the others see the same controls, locked), and the blend. */
function settingsCard(r, host) {
  // Players still reconnecting don't bring songs to the next game.
  const only = r.players.find((p) => p.id === r.settings.onlyFrom) || null; // "Whose music": one player's, or everyone's
  const contributors = only ? [only] : r.players.filter((p) => p.connected && hasMusic(p));
  const parts = contributors.map((p) => ({ id: p.id, name: p.name, n: p.estimate }));
  const useCharts = !only && (r.settings.charts || !contributors.length);
  if (useCharts) parts.push({ id: 'charts', name: 'Top Charts', n: 100 });
  const st = r.settings;
  // Everyone sees the host's choices; only the host can press them.
  const lock = host ? '' : 'disabled';
  const seg = (key, label, opts, text = (o) => o) => `<div class="seg" role="group" aria-label="${label}">${opts.map((o) => `<button id="set-${key}-${o}" aria-pressed="${st[key] === o}" class="${st[key] === o ? 'on' : ''}" data-action="setting" data-key="${key}" data-value="${o}" ${lock}>${text(o)}</button>`).join('')}</div>`;
  const tog = (key, label) => `<button id="set-${key}" class="toggle ${st[key] ? 'on' : ''}" role="switch" aria-label="${label}" aria-checked="${st[key]}" data-action="setting" data-key="${key}" data-value="${!st[key]}" ${lock}></button>`;

  const here = r.players.filter((p) => p.connected);
  const onClips = clipListeners(r);
  const audioNote = st.speed
    ? `⚡ Speed round: everyone hears ${st.speed} s of each song, twice, then the whole clip at the answer. It uses the 30-second clips, so only songs that have one are used.`
    : !onClips.length
    ? (here.some((p) => p.audio === 'deezer')
      ? '🎧 Everyone plays full songs (Spotify or Deezer), in sync.'
      : '🎧 Everyone plays full songs through Spotify, so any song in the mix can come up.')
    : onClips.length === here.length
      ? 'Everyone hears 30-second clips, so only songs that have a clip are used.'
      : `${onClips.map((p) => p.name).join(', ')} will hear 30-second clips, so everyone hears the same clip, in sync. Only songs that have a clip are used.`;

  const n = parts.length;
  const each = Math.floor(st.rounds / n);
  const split = st.rounds % n ? `${each}–${each + 1}` : `${each}`;
  const blendText = only
    ? !hasMusic(only)
      ? `${only.name} hasn’t added any music yet.`
      : `Only ${only.name}’s songs, in random order${st.sharedOnly ? ', and only the ones someone else here has too' : ''}. Everyone plays.`
    : contributors.length
    ? st.sharedOnly
      ? `Only songs at least two of you have (in the lists you picked or anywhere in your libraries), ${split} each out of ${st.rounds} where there are enough.`
      : `Same number of songs for everyone: ${split} each out of ${st.rounds}, in random order${st.preferShared ? ', with a few songs you have in common first' : ''}.`
    : 'Nobody has added music yet, so the game uses the Top Charts.';
  // Said before the game: whose songs won't be enough for their share, and what happens then.
  const few = contributors.some(hasMusic) && !st.sharedOnly ? parts.filter((p) => p.n < each) : [];
  const fewText = few.length ? ` ${few.map((p) => `${p.name} has ${p.n}`).join(', ')}: ${{
    fill: n > few.length ? 'the others play more songs to make up for it.' : 'the game is shorter.',
    stop: `the game stops at about ${st.rounds - few.reduce((s, p) => s + each - p.n, 0)} songs.`,
    loop: 'they come back in a new random order each time.',
  }[st.runOut]}` : '';

  const extras = [
    ['charts', 'Mix in the Top Charts', 'Top Charts mixed in'],
    ['noRepeats', 'Avoid songs already played, also on other days', 'No repeats'],
    ['commonArtists', 'Answers show only the artists they all share (no featured artists)', 'Shared artists only'],
  ];
  // Songs at least two players have: saved for last (each player's own songs go first), a few first, or nothing else.
  const common = st.sharedOnly ? 'only' : st.preferShared ? 'first' : 'mix';
  const commonSeg = `<div class="seg" role="group" aria-label="Songs in common">${Object.entries(COMMON_LABEL).map(([o, text]) => `<button id="set-common-${o}" aria-pressed="${common === o}" class="${common === o ? 'on' : ''}" data-action="set-common" data-value="${o}" ${lock}>${text}</button>`).join('')}</div>`;
  const extraOn = [common === 'only' ? 'Only songs in common' : common === 'first' ? 'Songs in common first' : null, { stop: 'Stops when songs run out', loop: 'Songs loop' }[st.runOut], ...extras.filter(([k]) => st[k]).map(([, , short]) => short)].filter(Boolean);
  // Someone without music can't be picked yet, but their name is there: it's an option for later.
  const whose = [{ id: '', name: 'Everyone', ok: true }, ...here.map((p) => ({ id: p.id, name: p.name, ok: hasMusic(p) }))];
  const whoseSeg = `<div class="seg names" role="group" aria-label="Whose music">${whose.map((w) => { const on = w.id === (st.onlyFrom || ''); return `<button id="set-from-${esc(w.id || 'all')}" aria-pressed="${on}" class="${on ? 'on' : ''}" data-action="set-from" data-id="${esc(w.id)}" ${host && (w.ok || on) ? '' : 'disabled'} title="${esc(w.ok ? w.name : `${w.name} hasn’t added any music yet`)}">${esc(w.name)}</button>`; }).join('')}</div>`;
  const controls = `<div class="settings ${host ? '' : 'locked'}">
        ${here.length > 1 || only ? `<div class="setting"><span>Whose music</span>${whoseSeg}</div>` : ''}
        <div class="setting"><span>Songs</span><span class="rounds-pick">${seg('rounds', 'Number of songs', ROUND_OPTIONS)}${roundsBox(r, host)}</span></div>
        <div class="setting"><span>Time to answer</span>${seg('roundTime', 'Time to answer', TIME_OPTIONS, (o) => `${o}s`)}</div>
        <div class="setting"><span>Answers to pick from</span>${seg('choices', 'Answers to pick from', CHOICE_OPTIONS)}</div>
        <div class="setting"><span>Songs start</span>${seg('startAt', 'Where songs start', ['intro', 'middle', 'random'], (o) => START_LABEL[o])}</div>
        <div class="setting"><span>Speed round <small class="muted">a few seconds, twice</small></span>${seg('speed', 'Speed round: seconds heard, twice', [0, 1, 3, 5], (o) => (o ? `${o}s` : 'Off'))}</div>
        <button class="fold ${S.moreOpts ? 'open' : ''}" data-action="more-opts" aria-expanded="${!!S.moreOpts}"><span><b>More options</b> · ${extraOn.join(', ') || 'songs in common, Top Charts, no repeats'}</span></button>
        ${S.moreOpts ? `<div class="setting"><span>Songs in common</span>${commonSeg}</div><div class="setting"><span>If someone runs out of songs</span>${seg('runOut', 'If someone runs out of songs', Object.keys(RUN_OUT_LABEL), (o) => RUN_OUT_LABEL[o])}</div>${extras.map(([k, label]) => `<div class="setting"><span>${label}</span>${tog(k, label)}</div>`).join('')}` : ''}
      </div>`;

  return `<section class="card glass settings-card">
    <div class="row"><span class="step" aria-hidden="true">2</span><h2 class="h3">Game settings</h2><span class="spacer"></span>
      <span class="small muted">${host ? 'Only you can change these' : 'The host picks these'}</span></div>
    ${controls}
    <div class="setting just-me"><span>Japanese songs in romaji, artists’ names in English <small class="muted">just for you</small></span>${jpToggle(r)}</div>
    <div class="blend">
      <div class="blend-bar" aria-hidden="true">${parts.map((p) => `<span style="flex-grow:1;--c:${colorOf(p.id)};${phaseDelay(3000)}" title="${esc(p.name)}"></span>`).join('')}</div>
      <div class="blend-legend">${parts.map((p) => `<span><i style="background:${colorOf(p.id)}"></i>${esc(p.name)} <span class="muted">${p.id === 'charts' ? 'top 100' : `~${fmt(p.n)}`}</span></span>`).join('')}</div>
      <p class="small muted" style="margin:8px 0 0">${esc(blendText + fewText)} ${esc(audioNote)}</p>
    </div>
  </section>`;
}

/** This player's own switch: Japanese names translated or as they are (lobby, and in game). */
function jpToggle(r) {
  return `<button id="my-translate" class="toggle ${r.translate ? 'on' : ''}" role="switch" aria-label="Japanese songs in romaji, artists’ names in English, just for you" aria-checked="${!!r.translate}" data-action="toggle-jp"></button>`;
}

function viewLoading() {
  const l = S.room.loading || { message: 'Getting ready…', progress: 0 };
  return `${appBar()}
  <div class="center-stage"><div>
    <div class="tt-slot tt-big" data-turntable></div>
    <h1 style="font-size:1.8rem">Mixing your blend</h1>
    <p class="muted" style="margin:6px 0 0">${esc(l.message)}</p>
    <div class="progress"><span style="width:${Math.round((l.progress || 0) * 100)}%"></span></div>
  </div></div>`;
}

/** `gained`: show what everyone won this round (the whole reveal); `counting`: animate it (the reveal's first draw only). */
function ranking(players, { gained = false, counting = false, showAnswered = false } = {}) {
  const sorted = byScore(players);
  return `<ul class="ranking">${sorted.map((p, i) => `
    <li class="rank ${p.id === S.room.you ? 'me' : ''} ${i === 0 && p.score > 0 ? 'lead' : ''}" data-id="${esc(p.id)}" style="${p.connected ? '' : 'opacity:.5'}">
      <span class="pos">${i === 0 && p.score > 0 ? '👑' : i + 1}</span>${avatar(p, 'sm')}
      <span class="nm">${esc(p.name)}
        <span class="st">${showAnswered
          ? p.answered ? `<b class="ok">✓</b> answered · ${secs(p.answerMs)}` : 'listening…'
          : p.streak > 1 ? `🔥 ${p.streak} in a row` : ''}</span>
      </span>
      <span style="text-align:right">
        <span class="pts" ${counting && p.lastPoints ? `data-count-from="${p.score - p.lastPoints}" data-count-to="${p.score}"` : ''}>${fmt(counting ? p.score - p.lastPoints : p.score)}</span>
        ${gained ? `<span class="delta ${p.lastPoints ? '' : 'zero'} ${counting ? '' : 'still'}">+${fmt(p.lastPoints || 0)}</span>` : ''}
      </span>
      ${kickButton(p)}
    </li>`).join('')}</ul>`;
}

/** Who got how many rounds this game, and anyone whose music couldn't be read. */
function mixNotice(r) {
  const mix = r.mix || [];
  const warnings = r.warnings || [];
  if (!mix.length && !warnings.length) return '';
  const serious = warnings.some((w) => w.startsWith('⚠'));
  return `<div class="notice ${serious ? '' : 'info'} mix-notice" role="status">
    ${mix.length ? `<div class="mix-line"><b>This game:</b> ${mix.map((m) => `<span class="mix-chip ${m.rounds ? '' : 'zero'}">${esc(m.name)} <b>${m.rounds}</b></span>`).join('')}</div>` : ''}
    ${warnings.map((w) => `<div class="small">${esc(w)}</div>`).join('')}
  </div>`;
}

/** Song 3 of 10, with a dot per song. */
function progressRow(g, extra = '') {
  return `<div class="game-head">
    <span class="songno"><span class="long">Song ${g.index + 1} of ${g.total}</span><span class="short" aria-hidden="true">${g.index + 1}/${g.total}</span></span>
    <span class="dots" aria-hidden="true">${Array.from({ length: g.total }, (_, i) => `<i class="${i < g.index ? 'd' : i === g.index ? 'n' : ''}"></i>`).join('')}</span>
    ${extra}
  </div>`;
}

/** Phones: your place and points on one line, above everything. */
function rankStrip(r, reveal) {
  const sorted = byScore(r.players);
  const i = sorted.findIndex((p) => p.id === r.you);
  if (i < 0) return '';
  const me = sorted[i];
  const ahead = sorted[i - 1];
  const right = reveal
    ? `<span class="${me.lastPoints ? 'gain' : 'muted'}">+${fmt(me.lastPoints || 0)} this round</span>`
    : ahead
      ? `<span class="muted">${ahead.score === me.score ? `Tied with ${esc(ahead.name)}` : `${esc(ahead.name)} +${fmt(ahead.score - me.score)} ahead`}</span>`
      : sorted.length > 1 && me.score > sorted[1].score ? '<span class="muted">You’re in the lead</span>' : '';
  return `<div class="rankstrip">${avatar(me, 'sm')}<b>${ordinal(i + 1)}</b><span class="muted">· ${fmt(me.score)} pts</span><span class="spacer"></span>${right}</div>`;
}

/** At the reveal: the fastest right answer. */
function fastestLine(players, results) {
  const order = byAnswerOrder(players);
  const fastestRight = order.find((p) => results[p.id]?.correct);
  return `<div class="fastest small">${fastestRight ? `⚡ Fastest: <b>${esc(fastestRight.name)}</b> ${secs(fastestRight.answerMs)}` : order.length ? 'Nobody got it right' : 'Nobody answered'}</div>`;
}

function viewGame(fresh) {
  const r = S.room;
  const g = r.game;
  if (g.phase === 'countdown') {
    return `${appBar()}
    <div class="center-stage"><div>
      <h1 class="sr-only">Song ${g.index + 1} of ${g.total} is about to start</h1>
      ${g.index === 0 ? mixNotice(r) : ''}
      <div class="label">${g.index === 0 ? 'Get ready' : `Song ${g.index + 1} of ${g.total} in`}</div>
      <div class="tt-wrap">
        <div class="tt-slot tt-big" data-turntable></div>
        <div class="countdown-num" data-countdown aria-hidden="true">3</div>
      </div>
    </div></div>`;
  }
  const reveal = g.phase === 'reveal' ? g.reveal : null;
  const mine = g.myChoice;
  const myResult = reveal?.results[r.you];
  const roundKey = `${r.code}:${g.index}`;
  const here = r.players.filter((p) => p.connected);
  const answeredCount = here.filter((p) => p.answered).length;

  let top;
  if (reveal) {
    const t = reveal.track;
    const right = g.choices.find((c) => c.correct);
    const me = r.players.find((p) => p.id === r.you);
    const banner = myResult?.correct
      ? `<div class="result good ${fresh ? 'rise' : ''}" role="status"><span class="big">Right · +<span ${fresh ? `data-count-from="0" data-count-to="${myResult.points}"` : ''}>${fresh ? 0 : fmt(myResult.points)}</span></span>
          <span class="spacer"></span><span class="muted">${me?.answerRank ? `${ordinal(me.answerRank)} to answer · ${secs(me.answerMs)}` : ''}</span></div>`
      : `<div class="result bad ${fresh ? 'rise' : ''}" role="status"><span class="big">${mine ? 'Wrong' : 'Too slow'} · it was ${right ? right.id.toUpperCase() : '?'}</span>
          <span class="spacer"></span><span class="muted">${mine ? `You picked ${mine.toUpperCase()}` : 'No answer'}</span></div>`;
    const owners = reveal.from.map((n) => {
      const p = r.players.find((x) => x.name === n);
      return `<span class="chip ${reveal.shared ? 'shared' : ''}"><i style="background:${p ? colorOf(p.id) : CHART_COLOR}"></i>${esc(n)}</span>`;
    }).join('');
    top = `${banner}
      <div class="card glass songcard">
        ${t.image ? `<img class="art" src="${esc(t.image)}" alt="">` : '<div class="tt-slot tt-stage" data-turntable></div>'}
        <div class="songcard-text">
          <div class="label">${reveal.shared ? '🤝 In common between' : 'From the library of'} <span class="from">${owners}</span></div>
          <h2 class="reveal-title">${esc(t.title)}</h2>
          <div class="muted">${esc(t.artists.join(', '))}${t.album ? ` · <span class="small">${esc(t.album)}</span>` : ''}</div>
          ${fastestLine(r.players, reveal.results)}
          ${holdersLine(reveal.holders)}
        </div>
        <div class="save-row">${saveButton(t, g.index)}</div>
      </div>`;
  } else {
    top = `<div class="card glass stage">
        <div class="tt-slot tt-stage" data-turntable></div>
        <div class="stage-text">
          <div class="label">${mine ? 'Locked in' : g.speed ? `⚡ Speed round · ${g.speed.ms / 1000} s × ${g.speed.plays}` : 'Listen'}</div>
          <h2>${mine ? 'See what the others picked…' : 'What’s playing?'}</h2>
          <p class="muted">${answeredCount ? `${answeredCount} of ${here.length} answered` : 'Pick the title. Faster right answers score more.'}</p>
        </div>
        <div class="ring" data-timer-ring style="--p:1" aria-hidden="true"><b data-timer-num>${g.duration}</b></div>
      </div>`;
  }

  const choices = g.choices.map((c, i) => {
    let cls = '';
    if (reveal) cls = c.correct ? 'correct' : c.id === mine ? `wrong ${fresh ? 'shake' : ''}` : 'dim';
    else if (c.id === mine) cls = 'mine';
    if (fresh && !reveal) cls += ' enter';
    // Who picked this one: at the reveal, and live once you've answered yourself.
    const pickers = (c.pickedBy || []).map((id) => r.players.find((p) => p.id === id)).filter(Boolean);
    const state = reveal ? (c.correct ? ', correct answer' : c.id === mine ? ', your answer, wrong' : '') : c.id === mine ? ', your answer' : '';
    // The slot never moves: it takes the hover and the press, so the lift and the squeeze of the
    // button inside can't pull its edge out from under the pointer.
    return `<div class="choice-slot" data-action="answer" data-id="${c.id}"><button class="choice ${cls}" id="choice-${c.id}" style="--c:${CHOICE_COLORS[i % CHOICE_COLORS.length]};animation-delay:${i * 70}ms" data-action="answer" data-id="${c.id}" aria-pressed="${c.id === mine}"
      aria-label="${c.id.toUpperCase()}: ${esc(c.title)} by ${esc(c.artist)}${state}" aria-keyshortcuts="${i + 1}"
      ${reveal || mine ? 'aria-disabled="true"' : ''}>
      <span class="letter" aria-hidden="true">${c.id.toUpperCase()}</span>
      ${reveal || mine ? '' : `<kbd class="key" aria-hidden="true">${i + 1}</kbd>`}
      <span class="ct">${esc(c.title)}</span>
      <span class="ca">${esc(c.artist)}</span>
      ${c.pickedBy ? `<span class="pickers">${pickers.map((p) => `<span class="picker ${isNew(`pk${roundKey}`, `${c.id}:${p.id}`) ? 'pop' : ''}" title="${esc(p.name)}: ${ordinal(p.answerRank)}, ${secs(p.answerMs)}">${avatar(p, 'sm')}<small>${p.answerRank === 1 ? '⚡' : ''}${secs(p.answerMs)}</small></span>`).join('')}</span>` : ''}
    </button></div>`;
  }).join('');

  return `${appBar()}
  <h1 class="sr-only">Song ${g.index + 1} of ${g.total}</h1>
  <div class="game ${reveal ? 'is-reveal' : 'is-question'}">
    <div class="game-main">
      ${progressRow(g, reveal ? '<span class="next muted small" data-next></span>' : '')}
      ${rankStrip(r, !!reveal)}
      ${reveal || mine ? reactionsRow(g) : '' /* once you've answered, then at the reveal: in the same spot, above the card that changes size */}
      ${top}
      <div class="choices n${g.choices.length}">${choices}</div>
    </div>
    <aside class="card glass ranking-card">
      <div class="row"><h2 class="h3">Ranking</h2><span class="spacer"></span><span class="small muted">${reveal ? 'this round' : `${answeredCount} of ${here.length} answered`}</span></div>
      ${ranking(r.players, { gained: !!reveal, counting: !!reveal && fresh, showAnswered: !reveal })}
    </aside>
  </div>`;
}

/** Highlights: the game's under the podium (3), the night's in the champion window (6). Picked at random by the server. */
function bestOfView(list, fresh, title = 'Best of the game') {
  if (!list?.length) return '';
  const names = (who) => who.map((p) => `<b style="color:${colorOf(p.id)}">${esc(p.name)}</b>`).join(' & ');
  return `<section class="best-of">
    <h2 class="h3">${title}</h2>
    <ul>${list.map((h, i) => `
      <li class="award ${fresh ? 'enter' : ''}" style="animation-delay:${fresh ? 400 + i * 90 : 0}ms">
        ${h.image ? `<img class="award-cover" src="${esc(h.image)}" alt="" loading="lazy">` : `<span class="award-icon" aria-hidden="true">${h.icon}</span>`}
        <span class="award-text">
          <span class="award-title">${h.image ? `${h.icon} ` : ''}${esc(h.title)}</span>
          ${h.who.length ? `<span class="award-who">${names(h.who)}</span>` : ''}
          <span class="award-detail">${esc(h.detail)}</span>
        </span>
      </li>`).join('')}</ul>
  </section>`;
}

function viewFinal(fresh) {
  const r = S.room;
  const sorted = byScore(r.players);
  const [p1, p2, p3] = sorted;
  const hostName = r.players.find((p) => p.id === r.hostId)?.name || 'the host';
  const place = (p, n) => (p
    ? `<div class="place p${n} ${fresh ? 'rise' : ''}">
        ${n === 1 ? '<span class="crown" aria-hidden="true">👑</span>' : ''}${avatar(p)}
        <b>${esc(p.name)}</b><span class="muted small">${fmt(p.score)} pts</span>
        <div class="block" style="--pc:${colorOf(p.id)}">${n}</div></div>`
    : '<div></div>');
  const winnerIsMe = p1?.id === r.you;
  return `${appBar()}
  <div style="text-align:center;margin:4px 0 6px">
    <div class="label">Game over</div>
    <h1 class="final-title">${winnerIsMe ? 'You win!' : `${esc(p1?.name || '')} wins!`}</h1>
  </div>
  <div class="podium">${place(p2, 2)}${place(p1, 1)}${place(p3, 3)}</div>
  ${bestOfView(r.final.bestOf, fresh)}
  ${mixNotice(r)}
  <div class="final-grid">
    <section class="card glass"><h2 class="h3">Final standings</h2>${ranking(r.players)}
      ${r.night?.games >= 2 ? `<div class="night night-final"><div class="row"><h2 class="h3">Tonight</h2><span class="spacer"></span><span class="small muted">${plural(r.night.games, 'game')}, points added up</span></div>${nightBoard(r.night.standings)}</div>` : ''}
      ${r.night ? endNightButton() : ''}
    </section>
    <section class="card glass" id="tracklist"><h2 class="h3">Tracklist</h2>
      <p class="muted small" style="margin:6px 0 0">Liked one? Open it in Spotify.</p>
      <ul class="track-grid">${r.final.tracks.map((t, i) => `
        <li style="animation-delay:${fresh ? i * 60 : 0}ms" class="${fresh ? 'enter' : ''}">
          <a target="_blank" rel="noopener" href="${spotifyLink(t)}" aria-label="${esc(t.title)} by ${esc(t.artists.join(', '))}, open in Spotify">
            ${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy">` : '<span class="ph"></span>'}
            <span class="tn">${i + 1}</span>
            <span class="meta"><span class="t">${esc(t.title)}</span><span class="s">${esc(t.artists.join(', '))}</span><span class="s">from ${esc(t.from.join(' & '))}</span>
              ${t.holders?.length ? `<span class="s also" title="${esc(t.holders.map((h) => `${h.name}: ${h.where.join(', ')}`).join(' · '))}">also in ${esc(t.holders.map((h) => h.name).join(', '))}’s library</span>` : ''}</span>
          </a>
          ${S.me?.spotify || dzCanSave() ? `<span class="card-save">${saveButton(t, i, true)}</span>` : ''}
        </li>`).join('')}</ul>
    </section>
  </div>
  ${actionBar(
    isHost() ? 'Same players, new songs <span class="muted">· everyone says they’re ready again</span>' : `<span class="muted">Waiting for ${esc(hostName)} to start another game</span>`,
    `<button class="btn btn-small" data-action="to-tracklist">See tracklist ↓</button>${isHost() ? '<button class="btn btn-primary btn-big btn-glow" data-action="lobby">Play again</button>' : ''}`,
  )}`;
}

// ---------------------------------------------------------------- render

function currentKey(r) {
  if (!r) return 'home';
  return `${r.code}:${r.state}:${r.game?.index ?? ''}:${r.game?.phase ?? ''}`;
}

function render() {
  const active = document.activeElement;
  const focusId = active?.id;
  const sel = focusId && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  // By name: search results come and go above the other lists.
  const scrollers = new Map([...document.querySelectorAll('.source-list')].map((el) => [el.dataset.list, el.scrollTop]));
  const settle = flip('.rank[data-id]');

  const r = S.room;
  const key = currentKey(r);
  const fresh = key !== S.viewKey;
  S.viewKey = key;

  let html;
  if (!r) html = viewHome();
  else if (r.state === 'lobby') html = viewLobby();
  else if (r.state === 'loading') html = viewLoading();
  else if (r.state === 'playing' && r.game) html = viewGame(fresh);
  else if (r.state === 'final' && r.final) html = viewFinal(fresh);
  else html = viewLoading();
  const chatScroll = $chatList.scrollTop;
  $app.innerHTML = html;
  document.body.classList.toggle('at-home', !r);
  document.body.classList.toggle('has-actionbar', !!$app.querySelector('.actionbar'));
  placeChat(chatScroll);

  document.querySelectorAll('.source-list').forEach((el) => { el.scrollTop = scrollers.get(el.dataset.list) || 0; });
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus({ preventScroll: true });
      if (sel) try { el.setSelectionRange(...sel); } catch { /* not a text input */ }
    }
  }
  if (!$tip.hidden) updateTip();
  settle();
  if (fresh) for (const el of $app.querySelectorAll('[data-count-to]')) countUp(el, Number(el.dataset.countFrom), Number(el.dataset.countTo));
  updateVisuals();
  tick();
}

/** Turntable mode + ambient background for the current screen. */
function updateVisuals() {
  const r = S.room;
  const slot = $app.querySelector('[data-turntable]');
  if (slot) turntable.mount(slot);
  const g = r?.state === 'playing' ? r.game : null;
  const glow = (a, b) => `radial-gradient(60% 50% at 25% 25%, ${a}, transparent 70%), radial-gradient(55% 50% at 80% 80%, ${b}, transparent 70%)`;

  if (!r) {
    turntable.set({ mode: 'idle', accent: PALETTE[0] });
    ambient.set('home', null);
  } else if (r.state === 'lobby') {
    turntable.set({ mode: 'idle' });
    const cs = r.players.map((p) => colorOf(p.id));
    ambient.set(`lobby:${cs.join()}`, glow(cs[0] || PALETTE[0], cs[1] || PALETTE[1]));
  } else if (r.state === 'loading') {
    turntable.set({ mode: 'loading', accent: PALETTE[0], covers: r.loading?.covers || [] });
    ambient.set('loading', glow(PALETTE[0], PALETTE[1]));
  } else if (g) {
    if (g.phase === 'reveal') {
      const img = g.reveal.track.image;
      turntable.set({ mode: 'reveal', cover: img || null, accent: S.accent });
      ambient.set(`reveal:${g.index}`, img ? `center / cover no-repeat url("${img.replace(/"/g, '%22')}")` : glow(S.accent, PALETTE[2]));
    } else {
      const acc = PALETTE[g.index % PALETTE.length];
      turntable.set({ mode: g.phase, accent: acc, cover: null });
      ambient.set(`q:${g.index}`, glow(acc, PALETTE[(g.index + 2) % PALETTE.length]));
    }
  } else if (r.state === 'final') {
    const top = byScore(r.players)[0];
    ambient.set('final', glow(top ? colorOf(top.id) : PALETTE[0], PALETTE[3]));
  }
}

/** Effects that belong to a change of phase rather than to a re-render. */
function onTransition(prev, st) {
  const g = st.state === 'playing' ? st.game : null;
  const pg = prev?.state === 'playing' ? prev.game : null;
  if (g && g.phase === 'reveal' && (pg?.phase !== 'reveal' || pg?.index !== g.index)) {
    const img = g.reveal.track.image;
    coverColor(img).then((c) => {
      S.accent = c || PALETTE[g.index % PALETTE.length];
      document.documentElement.style.setProperty('--accent', S.accent);
      turntable.set({ accent: S.accent });
    });
    if (g.reveal.results[st.you]?.correct) {
      requestAnimationFrame(() => {
        const el = document.querySelector('.choice.correct');
        const b = el?.getBoundingClientRect();
        if (b) confetti({ x: b.left + b.width / 2, y: b.top + b.height / 2, count: 70, power: 10 });
      });
    }
  }
  if (g && g.phase !== 'reveal') document.documentElement.style.setProperty('--accent', PALETTE[g.index % PALETTE.length]);
  if (st.state === 'final' && prev?.state !== 'final') {
    const top = byScore(st.players)[0];
    confetti({ rain: true, count: 180 });
    if (top?.id === st.you) setTimeout(() => confetti({ y: innerHeight * 0.35, count: 140, power: 14 }), 300);
  }
  if (st.state === 'lobby' && prev?.state !== 'lobby') document.documentElement.style.removeProperty('--accent');
}

// ---------------------------------------------------------------- screen-reader announcements

const $sr = document.getElementById('sr');
let warned = null;

function announce(text) {
  $sr.textContent = '';
  setTimeout(() => { $sr.textContent = text; }, 60); // re-trigger even if the text repeats
}

function announceChanges(prev, st) {
  const g = st.state === 'playing' ? st.game : null;
  const pg = prev?.state === 'playing' ? prev.game : null;
  if (st.state === 'loading' && prev?.state !== 'loading') announce('Mixing your blend. The game starts in a moment.');
  if (g && (g.phase !== pg?.phase || g.index !== pg?.index)) {
    if (g.phase === 'countdown') announce(`Song ${g.index + 1} of ${g.total} starts in 3 seconds.`);
    if (g.phase === 'question') announce(`Listen. Pick the title with keys 1 to ${g.choices?.length || 4}, or the buttons.`);
    if (g.phase === 'reveal') {
      const res = g.reveal.results[st.you];
      const c = g.choices.find((x) => x.correct);
      const me = st.players.find((p) => p.id === st.you);
      const first = byAnswerOrder(st.players)[0];
      const firstText = first ? ` ${first.id === st.you ? 'You were' : `${first.name} was`} first to answer.` : '';
      announce(`${res?.correct ? `Correct, plus ${res.points} points.` : res ? 'Wrong.' : 'Time’s up.'} It was ${c.title} by ${c.artist}.${firstText} You have ${me?.score ?? 0} points.`);
    }
  }
  if (st.state === 'final' && prev?.state !== 'final') {
    const top = byScore(st.players)[0];
    announce(`Game over. ${top.id === st.you ? 'You win' : `${top.name} wins`} with ${top.score} points.`);
  }
  if (st.state === 'lobby' && prev?.state === 'lobby') {
    const before = new Set(prev.players.map((p) => p.id));
    const joined = st.players.filter((p) => !before.has(p.id)).map((p) => p.name);
    if (joined.length) announce(`${joined.join(', ')} joined.`);
  }
}

// ---------------------------------------------------------------- timer / countdown

/** Write a text only when it changes: this runs every frame, and each write is a new layout. */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

const RING_STEPS = 500; // about half a pixel each around the timer's ring

function tick() {
  const g = liveGame();
  if (!g) return;
  const left = Math.max(0, g.deadline - now());
  const cd = document.querySelector('[data-countdown]');
  if (cd) {
    const n = String(Math.max(1, Math.ceil(left / 1000)));
    if (cd.textContent !== n || !cd.classList.contains('beat')) {
      cd.textContent = n;
      cd.classList.remove('beat');
      void cd.offsetWidth; // restart the pulse
      cd.classList.add('beat');
    }
  }
  const next = document.querySelector('[data-next]');
  if (next) {
    const s = Math.ceil(left / 1000);
    setText(next, g.phase !== 'reveal' || left <= 0 ? '' : g.index + 1 < g.total ? `Next song in ${s} s` : `Results in ${s} s`);
  }
  const ring = document.querySelector('[data-timer-ring]');
  const num = document.querySelector('[data-timer-num]');
  if (ring && g.phase === 'question') {
    const total = g.duration * 1000;
    const p = String(Math.round((left / total) * RING_STEPS) / RING_STEPS);
    if (ring.style.getPropertyValue('--p') !== p) ring.style.setProperty('--p', p);
    ring.classList.toggle('low', left < 4000);
    if (num) setText(num, String(Math.ceil(left / 1000)));
    const warnKey = `${S.room.code}:${g.index}`;
    if (left > 0 && left < 5000 && !g.myChoice && warned !== warnKey) {
      warned = warnKey;
      announce('5 seconds left');
    }
  }
}
(function loop() { tick(); requestAnimationFrame(loop); })();

// ---------------------------------------------------------------- clock: the server's time
// Everyone's sound starts at the same moment of the server's clock, so each browser needs to
// know that clock precisely. A few round trips; the fastest one says it best (the answer came
// back half-way through it). Without this, players far away would be late by their lag.

const clock = { samples: [], synced: false };
function pingClock() {
  const t0 = Date.now();
  socket.timeout(3000).emit('time:ping', (err, serverNow) => {
    if (err || typeof serverNow !== 'number') return;
    const t1 = Date.now();
    clock.samples = [...clock.samples, { rtt: t1 - t0, offset: serverNow - (t0 + t1) / 2, at: t1 }]
      .filter((x) => t1 - x.at < 120_000)
      .slice(-12);
    const best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    S.offset = best.offset;
    clock.synced = true;
  });
}
function syncClock() {
  for (let i = 0; i < 5; i++) setTimeout(pingClock, i * 200);
}
setInterval(pingClock, 15_000);

// ---------------------------------------------------------------- audio: 30-second clips

function makeAudio() {
  const a = new Audio();
  a.preload = 'auto';
  a.crossOrigin = 'anonymous'; // clip CDN sends CORS headers, which lets the visualizer read the sound
  return a;
}
let audio = makeAudio();
let preload = makeAudio();
let playingKey = null; // round whose clip is playing
let preparedKey = null; // round whose clip is loaded and positioned, waiting for its start time
let clipTimer = null;
let checkTimer = null;

function load(el, url) {
  if (url && el.src !== url) { el.src = url; el.load(); }
}

/** When this round's sound starts, in server time: announced during the countdown. */
const roundStart = (g) => (g.phase === 'countdown' ? g.deadline : g.startedAt);

// Phones (iOS above all) only let an audio player make sound once it has been started by a tap,
// and each player separately. Earworm swaps two players (one plays, the other loads the next
// song), so both are unlocked on the first taps, silently.
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
const unlocked = new WeakSet();
function unlockAudio() {
  for (const el of [audio, preload]) {
    if (unlocked.has(el)) continue;
    if (!el.paused) { unlocked.add(el); continue; }
    const hadSrc = !!el.getAttribute('src');
    if (!hadSrc) el.src = SILENT;
    el.muted = true;
    el.play()
      .then(() => { if (el !== audio || playingKey === null) el.pause(); unlocked.add(el); })
      .catch(() => {})
      .finally(() => {
        el.muted = false;
        if (!hadSrc && el.getAttribute('src') === SILENT) { el.removeAttribute('src'); el.load(); }
      });
  }
}

// Real-time frequency data for the turntable ring. Only wired once the AudioContext is
// running (it needs a click), otherwise routing audio through it would mute the clips.
let actx = null;
let graphReady = false;
function ensureAudioGraph() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    actx ||= new AC();
    actx.resume().then(() => {
      if (graphReady || actx.state !== 'running') return;
      const analyser = actx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.78;
      for (const el of [audio, preload]) actx.createMediaElementSource(el).connect(analyser);
      analyser.connect(actx.destination);
      turntable.setAnalyser(analyser);
      graphReady = true;
      // Once wired, the clips only sound while this engine runs. It can stop on its own (a call
      // or notification on a phone, headphones connecting, a sleeping tab): say so instead of
      // playing in silence.
      actx.onstatechange = () => { if (actx.state !== 'running' && playingKey !== null && !audio.paused) showSoundPrompt(); };
    }).catch(() => {});
  } catch { /* visualizer falls back to its animation */ }
}
const audioEngineOk = () => !graphReady || actx.state === 'running';

function showSoundPrompt() {
  $soundPrompt.hidden = false;
}
function hideSoundPrompt() {
  $soundPrompt.hidden = true;
}

// ---- Spotify full-song playback (Premium) -------------------------------------------
// The real song plays in this tab through Spotify's Web Playback SDK, starting at the
// position the server picked so everyone hears the same part. Non-Premium accounts and guests
// fall back to the 30-second clip. Phones too, until a short test (a tap, then 2 seconds of a
// song) showed that the player works there: Spotify says it runs on Android and iOS browsers,
// but a game of full songs has songs without a clip, so a phone that stays silent would hear nothing.

const SP = { player: null, deviceId: null, ready: false, status: 'off', error: null, token: null, tokenExp: 0, confirmed: false, lag: 500 };
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)); // iPadOS
let spKey = null; // round whose Spotify playback has started
let spFailedKey = null; // round where Spotify stayed silent: the clip plays instead
let spTimer = null;
let spCheckTimer = null;

async function spToken() {
  if (SP.token && Date.now() < SP.tokenExp - 60_000) return SP.token;
  const res = await fetch('/api/spotify/token');
  if (!res.ok) throw new Error('Spotify session expired');
  const j = await res.json();
  SP.token = j.accessToken;
  SP.tokenExp = j.expiresAt;
  return SP.token;
}

function spSetStatus(status, error = null) {
  SP.status = status;
  SP.error = error;
  SP.ready = status === 'ready';
  reportAudio();
  render();
}

function reportAudio() {
  if (S.room) socket.emit('audio:mode', { mode: SP.ready ? 'spotify' : DZ.ready ? 'deezer' : 'clips' });
}

// "One More Time" by Daft Punk: played for 2 seconds to see if full songs work on this phone.
const PHONE_TEST_SONG = 'spotify:track:0DiWol3AO6WpXZgp0goxAV';
let phoneMisses = 0; // rounds in a row where this phone's Spotify player stayed silent

/** A phone passed the test before (kept in this browser). Its player still needs a tap on each visit, like any sound there. */
const phoneWorks = () => store.get('phone-full', false);

/** The tap on "Try full songs": does the song really move forward? */
async function tryPhoneSongs() {
  if (!SP.player || !SP.deviceId || SP.status === 'testing') return;
  SP.player.activateElement?.(); // must be within the tap
  spUsed = true; // emptied after the next game, like a song of the game
  spSetStatus('testing');
  let works = false;
  try {
    await spPlay(PHONE_TEST_SONG, 60_000);
    let from = null;
    for (let i = 0; i < 12 && !works; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await SP.player.getCurrentState();
      if (!st || st.paused) continue;
      from ??= st.position;
      works = st.position - from >= 1500;
    }
  } catch (e) {
    console.warn('Spotify on this phone:', e.message);
  }
  spPause();
  phoneMisses = 0;
  store.set('phone-full', works);
  if (!works) return spSetStatus('error', 'Full songs don’t play on this phone, so you’ll hear 30-second clips.');
  spSetStatus('ready');
  toast('Full songs work on this phone 🎧');
}

/** Browsers only let the Spotify player make sound after a click that came after it loaded. */
function activateSpotify() {
  if (SP.player && !SP.confirmed) SP.player.activateElement?.();
}

function initSpotifyPlayer() {
  const sp = S.me?.spotify;
  if (SP.player || SP.status !== 'off' || !sp?.streaming || sp.premium === false) return;
  SP.status = 'loading';
  window.onSpotifyWebPlaybackSDKReady = () => {
    const player = new window.Spotify.Player({
      name: 'Earworm',
      getOAuthToken: (cb) => spToken().then(cb, () => spSetStatus('error', 'Your Spotify session expired, reconnect Spotify.')),
      volume,
    });
    player.addListener('ready', ({ device_id: id }) => { SP.deviceId = id; spSetStatus(IS_MOBILE && !phoneWorks() ? 'phone' : 'ready'); });
    player.addListener('not_ready', () => spSetStatus('loading'));
    player.addListener('initialization_error', ({ message }) => spSetStatus('unsupported', `This browser can’t run Spotify’s player (${message}). You’ll hear 30-second clips.`));
    player.addListener('authentication_error', () => spSetStatus('error', 'Spotify refused the player login. Reconnect Spotify.'));
    player.addListener('account_error', () => spSetStatus('error', 'Full songs need Spotify Premium. You’ll hear 30-second clips.'));
    player.addListener('playback_error', ({ message }) => console.warn('Spotify playback error:', message));
    // The browser blocked the sound (no click since the player loaded): play the clip and ask for a click.
    player.addListener('autoplay_failed', () => {
      if (spKey !== null) spFallback(spKey, 'the browser blocked Spotify’s sound');
      showSoundPrompt();
    });
    player.connect();
    SP.player = player;
  };
  const s = document.createElement('script');
  s.src = 'https://sdk.scdn.co/spotify-player.js';
  s.onerror = () => spSetStatus('error', 'Couldn’t load Spotify’s player (blocked by an extension?). You’ll hear 30-second clips.');
  document.head.append(s);
  setTimeout(() => {
    if (SP.status === 'loading') spSetStatus('error', 'Spotify’s player didn’t start. You’ll hear 30-second clips.');
  }, 20_000);
}

async function spPlay(uri, positionMs) {
  const token = await spToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const play = () => fetch(`https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(SP.deviceId)}`, {
    method: 'PUT', headers, body: JSON.stringify({ uris: [uri], position_ms: Math.max(0, Math.round(positionMs)) }),
  });
  let res = await play();
  if (res.status === 404) {
    // The browser player isn't registered as a device yet: transfer to it, then retry.
    await fetch('https://api.spotify.com/v1/me/player', { method: 'PUT', headers, body: JSON.stringify({ device_ids: [SP.deviceId], play: false }) });
    res = await play();
  }
  if (!res.ok) throw new Error(`Spotify play failed (${res.status})`);
}

function spPause() {
  SP.player?.pause().catch(() => {});
}

/** Spotify stayed silent for this round: the clip takes over, from the right point. */
function spFallback(key, why) {
  console.warn(`Spotify: ${why}`);
  clearTimeout(spCheckTimer);
  if (spKey === key) spPause();
  spKey = null;
  spFailedKey = key;
  if (IS_MOBILE && ++phoneMisses >= 2) {
    // It worked in the test but not in the game: clips from now on, for this phone.
    phoneMisses = 0;
    store.set('phone-full', false);
    spSetStatus('error', 'Full songs stopped playing on this phone, so you’ll hear 30-second clips.');
  }
  const cur = S.room?.game;
  if (cur && String(cur.index) === key && cur.phase !== 'reveal') {
    if (cur.audio) playClip(cur, key);
    else toast('Spotify couldn’t play this song.');
  }
}

/**
 * Spotify takes a variable time to start a song (SP.lag, learned round after round), so the
 * request goes out that much before the start time, already at the point the song will have
 * reached by then. Then the real position is checked and corrected.
 */
function startSpotify(g, key) {
  spUsed = true;
  if (spKey === key || spFailedKey === key) return;
  spKey = key;
  const start = roundStart(g);
  const sentAt = now();
  SP.player?.setVolume(volume).catch(() => {});
  spPlay(g.spotifyUri, g.positionMs + Math.max(0, sentAt + SP.lag - start))
    .then(() => {
      clearTimeout(spCheckTimer);
      spCheckTimer = setTimeout(() => spCheck(g, key, start, sentAt, 0), Math.max(1200, start + 1200 - now()));
    })
    .catch((e) => spFallback(key, e.message));
}

/** Is the song really playing, and at the right point? Silent → the clip; off → seek. */
async function spCheck(g, key, start, sentAt, round) {
  if (spKey !== key || !SP.player) return;
  const st = await SP.player.getCurrentState().catch(() => null);
  if (spKey !== key) return;
  if (!st || st.paused) {
    if (round < 1) { spCheckTimer = setTimeout(() => spCheck(g, key, start, sentAt, round + 1), 900); return; }
    spFallback(key, 'the song didn’t start');
    showSoundPrompt();
    return;
  }
  SP.confirmed = true;
  phoneMisses = 0;
  hideSoundPrompt();
  const want = g.positionMs + (now() - start);
  const off = st.position - want; // > 0: ahead, < 0: behind
  if (round === 0 && sentAt < start) SP.lag = Math.min(2000, Math.max(150, SP.lag * 0.5 + (SP.lag - off) * 0.5));
  if (Math.abs(off) > 250 && round < 2) {
    SP.player.seek(Math.max(0, Math.round(want + 120))).catch(() => {}); // +120: the seek itself takes a moment
    spCheckTimer = setTimeout(() => spCheck(g, key, start, sentAt, round + 1), 1500);
  }
}

// ---- Deezer full songs: the Earworm extension plays them in the player's own deezer.com tab ----
// Deezer doesn't let other sites play its songs, so the extension drives the player's open
// deezer.com tab (their own account): during the countdown it loads the song at the round's
// point, paused; it starts at the announced time, then it's checked and corrected like Spotify.

const DZ = { ext: document.documentElement.dataset.earwormDeezer || null, status: 'off', error: null, ready: false, lag: 250, fav: null };
const DEEZER_EXTENSION = 'https://github.com/LilahkC/Earworm/releases/latest/download/Earworm-Deezer.zip';
let dzKey = null; // round whose Deezer playback has started
let dzPreparedKey = null;
let dzFailedKey = null; // round Deezer couldn't play: the clip plays instead
let dzLoad = null;
let dzTimer = null;
let dzCheckTimer = null;
let extSeq = 0;
const extWaiting = new Map();

window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data?.earworm) return;
  if (e.data.earworm === 'ext-hello') {
    DZ.ext = e.data.version || '1';
    if (S.me) dzAutoConnect(); // otherwise init does it
  } else if (e.data.earworm === 'ext-reply') {
    extWaiting.get(e.data.id)?.(e.data.result);
    extWaiting.delete(e.data.id);
  }
});

/** Once per page: turn full Deezer songs back on if this browser had them on. */
let dzAuto = false;
function dzAutoConnect() {
  if (dzAuto || !DZ.ext) return;
  dzAuto = true;
  if (store.get('deezer-full', false)) connectDeezer();
  else render();
}

/** One command to the extension (and through it, to the Deezer tab). Never throws. */
function ext(cmd, args = {}, timeout = 15000) {
  if (!DZ.ext) return Promise.resolve({ ok: false, error: 'no-extension' });
  return new Promise((resolve) => {
    const id = ++extSeq;
    const timer = setTimeout(() => {
      extWaiting.delete(id);
      resolve({ ok: false, error: 'timeout' });
    }, timeout);
    extWaiting.set(id, (r) => {
      clearTimeout(timer);
      resolve(r || { ok: false, error: 'no-answer' });
    });
    window.postMessage({ earworm: 'ext-call', id, cmd, args }, location.origin);
  });
}

const DZ_SILENT = ['timeout', 'no-player', 'no-answer']; // nobody answered in the deezer.com tab
let dzBack = Promise.resolve(); // done when the deezer.com tab is ready again after its reload (see clearMedia)

/** Wait until the deezer.com tab answers: messages sent while it loads are lost. → does it answer? */
async function dzTabAnswers(ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await ext('position', {}, 1200);
    if (r.error === 'no-tab' || r.error === 'no-extension') return false;
    if (!DZ_SILENT.includes(r.error)) return true; // any answer, even "nothing is playing"
    await new Promise((res) => setTimeout(res, 400));
  }
  return false;
}

/** Add a song to the Favourite tracks (or take it out), also when the deezer.com tab is loading or was closed. */
async function dzFavorite(id, on) {
  await dzBack;
  let r = await ext('favorite', { id, on });
  if (r.error === 'no-tab') await ext('connect', {}, 1500); // opens the tab
  else if (!DZ_SILENT.includes(r.error)) return r;
  if (await dzTabAnswers()) r = await ext('favorite', { id, on });
  return r;
}

function dzSetStatus(status, error = null) {
  DZ.status = status;
  DZ.error = error;
  DZ.ready = status === 'ready';
  reportAudio();
  render();
  if (DZ.ready && dzCanSave() && !DZ.fav) loadDeezerFavorites();
}

/** ♥ goes to Deezer (Favourite tracks) for players with the extension on: version 1.1 and later can save. */
const dzCanSave = () => DZ.ready && versionAtLeast(DZ.ext, '1.1.0');
const versionAtLeast = (v, min) => {
  const a = String(v || '0').split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  return true;
};
/** ♥ with the Deezer extension: the game finds the song's Deezer id, the extension saves it in the player's own deezer.com tab. */
async function likeOnDeezer(t, index) {
  const key = dzKeyOf(t);
  if (S.saving.has(key)) return;
  const like = !isDzSaved(t); // click again to take it back out
  S.saving.add(key);
  render();
  let id = t.deezerId ? String(t.deezerId) : null;
  let error = null;
  if (!id) {
    const r = await new Promise((resolve) => socket.timeout(15000).emit('track:deezer', { index }, (err, res) => resolve(err ? { ok: false } : res)));
    id = r?.ok ? r.deezerId : null;
    if (!id) error = r?.error || 'This song couldn’t be found on Deezer.';
  }
  const res = id ? await dzFavorite(id, like) : null;
  S.saving.delete(key);
  if (res?.ok) {
    S.saved.set(key, like);
    if (DZ.fav) DZ.fav[like ? 'add' : 'delete'](id);
    if (like) socket.emit('track:liked', { index }); // the room only knows if we say so
    toast(like ? `♥ “${t.title}” is in your Deezer Favourite tracks` : `“${t.title}” removed from your Deezer Favourite tracks`);
    announce(like ? `${t.title} saved to your Deezer Favourite tracks.` : `${t.title} removed from your Deezer Favourite tracks.`);
  } else {
    error ||= res?.error === 'not-logged-in'
      ? 'Log in to Deezer in your deezer.com tab first.'
      : like ? 'Couldn’t save it to Deezer.' : 'Couldn’t remove it from Deezer.';
    toast(error, 6000);
  }
  render();
}

/** Which songs are already in the player's Deezer Favourite tracks (shown as ♥ Saved). */
async function loadDeezerFavorites() {
  const r = await ext('favorites', {}, 20000);
  if (r?.ok && Array.isArray(r.ids)) {
    DZ.fav = new Set(r.ids);
    render();
  }
}

const DZ_LOGIN = 'Log in to Deezer in the deezer.com tab (it only plays 30-second previews to visitors), then click “Try again”.';

async function connectDeezer() {
  store.set('deezer-full', true);
  dzSetStatus('connecting');
  // No answer at first: the tab is loading (it may just have been opened). Ask again once it answers.
  let r = await ext('connect', {}, 2500);
  if (r.error === 'timeout' && (await dzTabAnswers())) r = await ext('connect', {}, 45000);
  if (DZ.status !== 'connecting') return; // turned off meanwhile
  if (r.error === 'no-player') dzSetStatus('limited', 'No Deezer player in the deezer.com tab: log in to Deezer there, then click “Try again”.');
  else if (!r.ok) dzSetStatus('error', 'Couldn’t reach the deezer.com tab. Reload it, then click “Try again”.');
  else if (r.limited) dzSetStatus('limited', DZ_LOGIN);
  else dzSetStatus('ready');
}

function disconnectDeezer() {
  store.set('deezer-full', false);
  if (dzKey !== null || dzPreparedKey !== null) ext('stop');
  dzKey = dzPreparedKey = null;
  dzSetStatus('off');
}

/** During the countdown: the song is loaded at the round's point, and a timer starts it. */
function dzPrepare(g, key) {
  dzUsed = true;
  if (dzPreparedKey === key) return;
  dzPreparedKey = key;
  // The tab may still be loading, when a game starts right after another: then this round uses the clip.
  // Same when the song takes too long (3 s of countdown, plus 1.5): a late or unavailable song would be silence.
  const patience = g.audio ? 4500 : 12000;
  const ready = Promise.race([dzBack.then(() => true), new Promise((res) => setTimeout(() => res(false), 2500))]);
  dzLoad = ready.then((ok) => (ok ? ext('load', { id: g.deezerId, positionMs: g.positionMs }, patience) : { ok: false, error: 'the Deezer tab is still loading' })).then((r) => {
    if (r.ok && r.limited) dzSetStatus('limited', DZ_LOGIN);
    if (!r.ok || r.limited) {
      throw new Error(r.error === 'blocked'
        ? 'the browser blocked the Deezer tab’s sound (click once in that tab)'
        : r.limited ? 'not logged in to Deezer' : r.error || 'it didn’t load');
    }
    return r;
  });
  dzLoad.catch((e) => dzFallback(key, e.message));
  clearTimeout(dzTimer);
  dzTimer = setTimeout(() => startDeezer(key), Math.max(0, g.deadline - now() - DZ.lag));
}

/** Sent DZ.lag before the start (resuming takes about that long), then checked. */
async function startDeezer(key) {
  const g = liveGame();
  if (!g || String(g.index) !== key || dzKey === key || dzFailedKey === key) return;
  dzKey = key;
  try {
    await dzLoad;
  } catch {
    return; // dzFallback took over
  }
  if (dzKey !== key) return;
  const start = roundStart(g);
  if (now() > start - DZ.lag + 300) {
    // Loading took longer than the countdown: jump to where everyone else is.
    await ext('seek', { positionMs: g.positionMs + (now() - start) + DZ.lag });
  }
  const sentAt = now();
  ext('play');
  clearTimeout(dzCheckTimer);
  dzCheckTimer = setTimeout(() => dzCheck(g, key, start, sentAt, 0), Math.max(1200, start + 1200 - now()));
}

/** Is the song really playing, and at the right point? Silent → the clip; off → seek. */
async function dzCheck(g, key, start, sentAt, round) {
  if (dzKey !== key) return;
  const st = await ext('position', {}, 3000);
  if (dzKey !== key) return;
  if (!st.ok || st.songId !== String(g.deezerId) || !st.playing) {
    if (round < 1) {
      dzCheckTimer = setTimeout(() => dzCheck(g, key, start, sentAt, round + 1), 900);
      return;
    }
    dzFallback(key, 'the song didn’t start (an ad, or the tab was busy)');
    return;
  }
  // The tab reported its position at st.at (this computer's clock): where should it have been?
  const want = g.positionMs + (st.at + S.offset - start);
  const off = st.positionMs - want; // > 0: ahead, < 0: behind
  if (round === 0 && sentAt < start) DZ.lag = Math.min(1500, Math.max(60, DZ.lag * 0.5 + (DZ.lag - off) * 0.5));
  if (Math.abs(off) > 200 && round < 3) {
    ext('seek', { positionMs: g.positionMs + (now() - start) + 30 }); // +30: the message's trip
    dzCheckTimer = setTimeout(() => dzCheck(g, key, start, sentAt, round + 1), 1500);
  }
}

/** Deezer couldn't play this round: the clip takes over. */
function dzFallback(key, why) {
  console.warn(`Deezer: ${why}`);
  clearTimeout(dzCheckTimer);
  clearTimeout(dzTimer);
  if (dzKey === key) ext('stop');
  dzKey = null;
  dzFailedKey = key;
  const cur = liveGame();
  if (cur && String(cur.index) === key && cur.phase !== 'reveal') {
    if (cur.phase === 'countdown') prepareClip(cur, key);
    else if (cur.audio) playClip(cur, key);
    else toast('Deezer couldn’t play this song.');
  }
}

// ---- clips: loaded and positioned during the countdown, started at the announced time ----

/** During the countdown: load the clip, jump to the round's point now (not at the start), and set a timer. */
function prepareClip(g, key) {
  if (preparedKey === key || !g.audio) return;
  preparedKey = key;
  load(preload, g.audio);
  const at = (g.clipOffsetMs || 0) / 1000;
  const seek = () => { try { if (Math.abs(preload.currentTime - at) > 0.05) preload.currentTime = at; } catch { /* not seekable yet */ } };
  if (preload.readyState >= 1) seek();
  else preload.addEventListener('loadedmetadata', seek, { once: true });
  clearTimeout(clipTimer);
  clipTimer = setTimeout(() => {
    const cur = liveGame();
    if (cur && String(cur.index) === key && cur.phase !== 'reveal') playClip(cur, key);
  }, Math.max(0, g.deadline - now()));
}

/** Where the clip should be right now: the round's point plus the time since the start. */
function clipTarget(g) {
  return (g.clipOffsetMs || 0) / 1000 + Math.max(0, now() - roundStart(g)) / 1000;
}

// ---- speed round: a few seconds of the clip, twice (silence in between), then the clip at the reveal ----
let speedTimer = null;
let speedRevealKey = null;

/** In a speed round, should the clip be heard now, and from where? And when does that change next? */
function speedWant(g) {
  const { ms, plays, gapMs } = g.speed;
  const off = (g.clipOffsetMs || 0) / 1000;
  const start = roundStart(g);
  const e = now() - start;
  if (e < 0) return { on: false, t: off, next: start };
  for (let i = 0; i < plays; i++) {
    const a = i * (ms + gapMs);
    if (e < a) return { on: false, t: off, next: start + a };
    if (e < a + ms) return { on: true, t: off + (e - a) / 1000, next: start + a + ms };
  }
  return { on: false, t: off, next: null };
}

/** Play or pause the clip to match the speed round's timing, and come back at the next change. */
function speedSync(key) {
  clearTimeout(speedTimer);
  const g = liveGame();
  // The clip starts at the announced time, which can come a moment before the "question" update.
  if (!g?.speed || String(g.index) !== key || playingKey !== key || g.phase === 'reveal') return;
  const w = speedWant(g);
  if (w.on) {
    try { if (Math.abs(audio.currentTime - w.t) > 0.06) audio.currentTime = w.t; } catch { /* not seekable yet */ }
    if (audio.paused) audio.play().then(() => { if (audioEngineOk()) hideSoundPrompt(); }).catch(() => showSoundPrompt());
  } else if (!audio.paused || Math.abs(audio.currentTime - w.t) > 0.06) {
    audio.pause();
    try { audio.currentTime = w.t; } catch { /* not seekable yet */ } // ready for the next time
  }
  if (w.next != null) speedTimer = setTimeout(() => speedSync(key), Math.max(0, w.next - now()));
}

/** The answer of a speed round: the clip plays on its own, from the start of the excerpt. */
function speedReveal(g, key) {
  if (speedRevealKey === key || playingKey !== key) return;
  speedRevealKey = key;
  clearTimeout(speedTimer);
  try { audio.currentTime = (g.clipOffsetMs || 0) / 1000; } catch { /* not seekable */ }
  audio.play().catch(() => {});
}

function playClip(g, key) {
  if (!g.audio || playingKey === key) return;
  clearTimeout(clipTimer);
  if (preload.src === g.audio) [audio, preload] = [preload, audio];
  else load(audio, g.audio);
  preload.pause();
  playingKey = key;
  audio.volume = volume;
  if (g.speed) {
    if (audio.readyState >= 1) speedSync(key);
    else audio.addEventListener('loadedmetadata', () => speedSync(key), { once: true });
    return;
  }
  const seek = () => {
    const t = clipTarget(g);
    try { if (t < 29 && Math.abs(audio.currentTime - t) > 0.05) audio.currentTime = t; } catch { /* not seekable yet */ }
  };
  if (audio.readyState >= 1) seek();
  else audio.addEventListener('loadedmetadata', seek, { once: true });
  audio.play().then(() => { if (audioEngineOk()) hideSoundPrompt(); }).catch(() => showSoundPrompt());
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => checkClip(key), 2000);
}

/** Two seconds in: is the clip really audible? If the audio engine stalled, wake it or ask for a tap. */
function checkClip(key) {
  if (playingKey !== key) return;
  if (graphReady && actx.state !== 'running') {
    actx.resume().catch(() => {}).finally(() => { if (actx.state !== 'running') showSoundPrompt(); });
  }
  if (audio.paused) showSoundPrompt();
}

// Keep each clip in step with everyone else's: if it drifted (slow loading, a busy computer),
// jump to where it should be.
setInterval(() => {
  const g = liveGame();
  if (!g || g.speed || g.phase === 'reveal' || playingKey !== String(g.index)) return;
  if (audio.paused || audio.seeking || audio.readyState < 3 || now() < roundStart(g)) return;
  const want = clipTarget(g);
  if (want < (audio.duration || 30) - 1 && Math.abs(audio.currentTime - want) > 0.15) {
    try { audio.currentTime = want; } catch { /* not seekable */ }
  }
}, 500);

// ---- routing: which source plays this round -----------------------------------------

// Whether this game played through Spotify's player or the Deezer tab (to clear them when it ends).
let spUsed = false;
let dzUsed = false;
let hadGame = false;

/**
 * The game is over (or left): nothing stays behind in the computer's media controls (Windows'
 * media flyout, the browser's media button, the keyboard's play key), so nobody can resume a song.
 * The clip players are emptied; Spotify's player in this tab is reconnected fresh, with no song;
 * the deezer.com tab is reloaded by the extension (it comes back with nothing playing).
 */
function clearMedia() {
  for (const el of [audio, preload]) {
    el.pause();
    if (el.getAttribute('src')) { el.removeAttribute('src'); el.load(); }
  }
  try {
    if (navigator.mediaSession) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; }
  } catch { /* not supported */ }
  if (spUsed && SP.player) {
    const player = SP.player;
    player.disconnect();
    SP.ready = false;
    SP.deviceId = null;
    if (IS_MOBILE) SP.confirmed = false; // a phone may want a tap again for the reconnected player
    setTimeout(() => { if (SP.player === player) player.connect(); }, 800); // ready again (a new device) well before the next game
  }
  if (dzUsed) dzBack = ext('reset').then(() => new Promise((res) => setTimeout(res, 1000))).then(() => dzTabAnswers()); // 1 s: the old page goes away
  spUsed = false;
  dzUsed = false;
}

function syncAudio() {
  const r = S.room;
  const g = r?.state === 'playing' ? r.game : null;
  if (g) hadGame = true;
  else if (hadGame) {
    hadGame = false;
    clearMedia();
  }
  if (!g) {
    audio.pause();
    if (spKey !== null) spPause();
    if (dzKey !== null || dzPreparedKey !== null) ext('stop');
    for (const t of [spTimer, spCheckTimer, clipTimer, checkTimer, dzTimer, dzCheckTimer, speedTimer]) clearTimeout(t);
    playingKey = null;
    speedRevealKey = null;
    preparedKey = null;
    spKey = null;
    dzKey = null;
    dzPreparedKey = null;
    hideSoundPrompt();
    return;
  }
  const key = `${g.index}`;
  // While Spotify has paused the app, full songs can't be started: play the clip.
  const viaSpotify = SP.ready && !!g.spotifyUri && !(r.spotifyPausedUntil > now()) && spFailedKey !== key;
  const viaDeezer = !viaSpotify && DZ.ready && !!g.deezerId && dzFailedKey !== key;
  if (g.phase === 'countdown') {
    if (playingKey !== null && playingKey !== key) { audio.pause(); playingKey = null; }
    if (spKey !== null && spKey !== key) { spPause(); spKey = null; clearTimeout(spCheckTimer); }
    if (viaSpotify) {
      // Spotify needs a moment to start: send it that much before the start time.
      clearTimeout(spTimer);
      spTimer = setTimeout(() => startSpotify(g, key), Math.max(0, g.deadline - now() - SP.lag));
      if (g.audio) load(preload, g.audio); // the clip is ready in case Spotify stays silent
    } else if (viaDeezer) {
      if (dzKey !== null && dzKey !== key) { dzKey = null; clearTimeout(dzCheckTimer); }
      dzPrepare(g, key);
    } else {
      // A clip round (a song from someone's file, say) after a Deezer one: silence the Deezer tab.
      if (dzKey !== null && dzKey !== key) { ext('stop'); dzKey = null; dzPreparedKey = null; clearTimeout(dzCheckTimer); }
      prepareClip(g, key);
    }
  } else if (g.phase === 'question') {
    if (viaSpotify) startSpotify(g, key);
    else if (viaDeezer) dzPrepare(g, key); // joined during the round: load and start now
    else playClip(g, key);
  } else if (g.phase === 'reveal') {
    if (g.speed) speedReveal(g, key);
    if (g.nextAudio) load(preload, g.nextAudio);
  }
}

$soundPrompt.addEventListener('click', () => {
  ensureAudioGraph();
  activateSpotify();
  unlockAudio();
  const g = liveGame();
  if (playingKey !== null && g?.speed && g.phase !== 'reveal') {
    hideSoundPrompt();
    speedSync(playingKey); // asks again if the browser still blocks it
  } else if (playingKey !== null) {
    if (g && String(g.index) === playingKey) {
      try { audio.currentTime = clipTarget(g); } catch { /* not seekable */ }
    }
    audio.play().then(() => hideSoundPrompt()).catch(() => toast('Your browser is still blocking audio.'));
  } else {
    hideSoundPrompt();
  }
});

// ---------------------------------------------------------------- actions

function nameValue() {
  const v = document.getElementById('name')?.value.trim() || S.me?.name || '';
  if (!v) { toast('Pick a name first'); document.getElementById('name')?.focus(); return null; }
  S.me.name = v.slice(0, 20);
  return S.me.name;
}

function onJoined(res, code) {
  if (!res?.ok) {
    S.joinError = res?.error || 'Couldn’t join.';
    if (res?.login) {
      // Not logged in to Spotify (e.g. the login ran out): log in, then come back to this room.
      S.me.spotify = null;
      S.pendingCode = code || null;
      S.room = null;
      S.joinError = null;
    } else {
      S.pendingCode = null;
      history.replaceState(null, '', '/');
    }
    render();
    return;
  }
  S.joinError = null;
  S.pendingCode = null;
  if (location.pathname !== `/r/${res.code}`) history.replaceState(null, '', `/r/${res.code}`);
  if (S.me.spotify && S.libraryState === 'idle') loadLibrary();
  reportAudio();
}

function joinRoom(code, name) {
  socket.emit('room:join', { code, name }, (res) => onJoined(res, code));
}

async function refreshMe() {
  try {
    S.me = await (await fetch('/api/me')).json();
  } catch { /* keep the old one */ }
}

async function loadLibrary() {
  S.libraryState = 'loading';
  render();
  try {
    const res = await fetch('/api/library');
    if (res.status === 401) {
      S.me.spotify = null;
      S.libraryState = 'idle';
      toast('Your Spotify session expired, connect again.');
      return render();
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `error ${res.status}`);
    S.library = body;
    S.libraryState = 'ready';
    S.libraryError = null;
  } catch (e) {
    S.libraryState = 'error';
    S.libraryError = e.message;
  }
  render();
}

function emitSources(next) {
  const me = myPlayer();
  if (!me) return;
  me.sources = next; // optimistic
  socket.emit('sources:set', next);
  render();
}

const actions = {
  home(e) { e.preventDefault(); if (S.room) actions.leave(); },
  create() {
    const name = nameValue();
    if (name) socket.emit('room:create', { name }, onJoined);
  },
  join(e, el) {
    const name = nameValue();
    const code = (el.dataset.code || document.getElementById('code')?.value || '').trim().toUpperCase();
    if (!name) return;
    if (!/^[A-Z]{4}$/.test(code)) { toast('Room codes are 4 letters'); return; }
    joinRoom(code, name);
  },
  'forget-code'() { S.pendingCode = null; history.replaceState(null, '', '/'); render(); },
  leave() {
    if (S.room?.state === 'playing' && !confirm('Leave the game? Your points stay on the board, but you stop playing.')) return;
    socket.emit('room:leave');
    S.room = null;
    history.replaceState(null, '', '/');
    syncAudio();
    render();
  },
  'copy-link'() {
    // The host plays on 127.0.0.1, which only works on their computer: invite with the public link.
    const origin = S.me?.host && S.me.publicUrl ? S.me.publicUrl : location.origin;
    const url = `${origin}/r/${S.room.code}`;
    navigator.clipboard?.writeText(url).then(() => toast('Invite link copied'), () => toast(url, 6000));
  },
  async 'spotify-logout'() {
    if (S.room) actions.leave();
    await fetch('/api/spotify/logout', { method: 'POST' });
    SP.player?.disconnect();
    Object.assign(SP, { player: null, deviceId: null, ready: false, status: 'off', error: null, token: null });
    S.me.spotify = null;
    S.me.name = '';
    S.library = null;
    S.libraryState = 'idle';
    render();
  },
  copy(e, el) {
    const text = el.dataset.text;
    navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast(text, 6000));
  },
  async 'save-setup'() {
    const clientId = document.getElementById('client-id')?.value.trim() || '';
    const res = await fetch('/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      S.setupError = body.error || 'Couldn’t save.';
      return render();
    }
    S.setupError = null;
    await refreshMe();
    toast('Spotify is connected. Log in to play!');
    render();
  },
  'paste-clear'() { socket.emit('pasted:clear'); },
  'local-pick'() { document.getElementById('local-files')?.click(); },
  'local-folder'() { document.getElementById('local-folder')?.click(); },
  'local-stop'() { LOCAL.stop = true; LOCAL.queue = []; if (LOCAL.job) LOCAL.job.total = LOCAL.job.done + 1; render(); },
  'local-bring'(e, el) {
    el.disabled = true;
    socket.timeout(15000).emit('local:bring', {}, (err, res) => {
      if (!err && res?.ok) {
        toast(`${plural(res.added, 'song')} back in the blend`);
        announce(`${plural(res.added, 'song')} back in the blend`);
      } else {
        toast(res?.error || 'The game didn’t answer. Try again.', 6000);
        render();
      }
    });
  },
  'local-remove'(e, el) { socket.emit('local:remove', { key: el.dataset.key }); },
  'local-clear'() {
    const n = myPlayer()?.local?.count || 0;
    if (confirm(`Remove all ${plural(n, 'song')} from your files?`)) socket.emit('local:clear');
  },
  'local-all'() { S.localAll = !S.localAll; render(); },
  'open-list'(e, el) {
    const d = el.dataset;
    openList({ source: d.source, id: d.id, kind: d.kind, name: d.name, image: d.image || null }, el);
  },
  'close-list'() { closeList(); },
  'more-songs'() { loadListPage(); },
  'toggle-song'(e, el) {
    const P = S.panel;
    const t = P?.songs.find((x) => x.key === el.dataset.key);
    if (!t) return;
    const out = !songOut(P, t);
    setSongOut(t.key, out);
    // Just this row and the count: a full redraw would jump the list back to the top.
    el.classList.toggle('out', out);
    el.setAttribute('aria-checked', String(!out));
    $panel.querySelector('#panel-count').textContent = panelCount(P);
    $panel.querySelector('.panel footer').innerHTML = panelFooter(P);
  },
  'keep-song'(e, el) {
    const key = el.dataset.key;
    const on = el.getAttribute('aria-pressed') !== 'true';
    socket.emit('song:keep', { key, on });
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', String(on));
    if (!S.panel) return; // songs from files: the lobby is redrawn with the server's answer
    S.panel.kept.set(key, on);
    $panel.querySelector('#panel-count').textContent = panelCount(S.panel);
  },
  'tick-all'() { setShownOut(false); },
  'untick-all'() { setShownOut(true); },
  'toggle-lists'(e, el) {
    const id = el.dataset.id;
    if (S.openLists.has(id)) S.openLists.delete(id);
    else S.openLists.add(id);
    render();
  },
  like(e, el) {
    e.preventDefault();
    const g = S.room?.game;
    const index = Number(el.dataset.index);
    const t = S.room?.state === 'final' ? S.room.final?.tracks?.[index] : g?.reveal?.track;
    if (!t) return;
    if (dzCanSave()) return likeOnDeezer(t, index);
    const key = savedKey(t);
    if (S.saving.has(key)) return;
    const like = !isSaved(t); // click again to take it back out
    S.saving.add(key);
    render();
    socket.emit('track:like', { index, like }, (res) => {
      S.saving.delete(key);
      if (res?.ok) {
        S.saved.set(key, like);
        toast(like ? `♥ “${t.title}” is in your Liked Songs` : `“${t.title}” removed from your Liked Songs`);
        announce(like ? `${t.title} saved to your Liked Songs.` : `${t.title} removed from your Liked Songs.`);
      } else {
        toast(res?.error || (like ? 'Couldn’t save it.' : 'Couldn’t remove it.'), 6000);
      }
      render();
    });
  },
  kick(e, el) {
    const name = el.dataset.name;
    if (!confirm(`Remove ${name} from the room?\n\nAll of ${name}’s songs leave the game too, and ${name} can’t come back to this room.`)) return;
    socket.emit('player:kick', { id: el.dataset.id });
    toast(`${name} was removed`);
  },
  'deezer-toggle'(e, el) { e.preventDefault(); socket.emit('deezer:toggle', { id: el.dataset.id, kind: el.dataset.kind }); },
  'spotlist-remove'(e, el) { e.preventDefault(); socket.emit('spotlist:remove', { id: el.dataset.id }); },
  'find-clear'() { clearFind(); document.getElementById('music-find')?.focus(); },
  'find-add'(e, el) {
    const { kind, id, on } = el.dataset;
    const key = `${kind}:${id}`;
    if (S.find.adding.has(key)) return;
    if (on === 'true') return socket.emit('deezer:toggle', { id, kind });
    S.find.adding.add(key);
    render();
    submitDeezer(`https://www.deezer.com/${kind}/${id}`, () => S.find.adding.delete(key));
  },
  'get-full'() { S.getFull = !S.getFull; render(); },
  'full-deezer'() { S.musicTab = 'deezer'; S.dzHelp = true; S.getFull = false; render(); document.querySelector('.dz-full')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); },
  'phone-full'() { tryPhoneSongs(); },
  'close-login-problem'() { S.loginProblem = null; render(); },
  'deezer-clear'() { socket.emit('deezer:clear'); },
  'deezer-full-on'() { connectDeezer(); },
  'deezer-full-off'() { disconnectDeezer(); },
  'skip-setup'() { S.skipSetup = true; render(); },
  'show-setup'() { S.skipSetup = false; render(); },
  'reload-library'() { loadLibrary(); },
  async 'refresh-music'(e, el) {
    const source = el.dataset.source;
    if (S.refreshing) return;
    S.refreshing = source;
    render();
    try {
      await (source === 'spotify' ? refreshSpotify() : refreshDeezer());
    } finally {
      S.refreshing = null;
      render();
    }
  },
  'toggle-liked'(e) {
    e.preventDefault();
    const me = myPlayer();
    emitSources({ ...me.sources, liked: !me.sources.liked, likedTotal: S.library?.likedTotal || 0 });
  },
  'toggle-playlist'(e, el) {
    e.preventDefault();
    const me = myPlayer();
    const id = el.dataset.id;
    const has = me.sources.playlists.some((p) => p.id === id);
    const pl = S.library.playlists.find((p) => p.id === id);
    const playlists = has
      ? me.sources.playlists.filter((p) => p.id !== id)
      : [...me.sources.playlists, { id, name: pl.name, total: pl.total || 0, image: pl.image || null }];
    emitSources({ ...me.sources, playlists });
  },
  setting(e, el) {
    const key = el.dataset.key;
    let value = el.dataset.value;
    value = value === 'true' ? true : value === 'false' ? false : /^\d+$/.test(value) ? Number(value) : value;
    socket.emit('settings:set', { [key]: value });
  },
  start() {
    unlockAudio(); // on this click, so the first clip can play on its own
    socket.emit('game:start', {}, (res) => { if (res && !res.ok && res.error) toast(res.error); });
  },
  ready(e, el) {
    unlockAudio(); // the game may start without another click from this player
    socket.emit('ready:set', { ready: el.dataset.value === 'true' });
  },
  answer(e, el) {
    const g = S.room?.game;
    if (!g || g.phase !== 'question' || g.myChoice) return;
    g.myChoice = el.dataset.id; // optimistic
    socket.emit('answer', { choiceId: el.dataset.id });
    render();
  },
  lobby() { socket.emit('game:lobby'); },
  'music-tab'(e, el) { S.musicTab = el.dataset.tab; render(); },
  'home-tab'(e, el) {
    const typed = document.getElementById('name')?.value.trim();
    if (typed && S.me) S.me.name = typed.slice(0, 20); // the tabs redraw the card: keep the name
    S.homeTab = el.dataset.tab;
    render(); document.getElementById(el.dataset.tab === 'join' ? 'code' : 'name')?.focus(); },
  'dz-help'() { S.dzHelp = !S.dzHelp; render(); },
  'more-opts'() { S.moreOpts = !S.moreOpts; render(); },
  'end-night'() {
    if (confirmTwice('confirmNight')) socket.emit('night:end');
  },
  'close-night'() { closeNightResult(); },
  // Host: end the game now, for everyone, back to the lobby (asked twice).
  'end-game'() {
    if (confirmTwice('confirmEnd', () => document.querySelector('[data-action="end-game"]')?.focus())) socket.emit('game:lobby');
  },
  'toggle-jp'() {
    if (!S.room) return;
    S.room.translate = !S.room.translate; // shown at once; the server sends the names to match
    socket.emit('pref:translate', { on: S.room.translate });
    render();
  },
  'chat-toggle'() {
    S.chatOpen = !S.chatOpen;
    store.set('chat-open', S.chatOpen);
    if (S.chatOpen) S.chatUnread = 0;
    placeChat();
    renderChatList();
    (S.chatOpen ? $chat.querySelector('#chat-input') : $chatFab).focus();
  },
  'set-from'(e, el) { socket.emit('settings:set', { onlyFrom: el.dataset.id || null }); },
  'set-common'(e, el) {
    const v = el.dataset.value;
    socket.emit('settings:set', { preferShared: v === 'first', sharedOnly: v === 'only' });
  },
  react(e, el) {
    socket.emit('react', { emoji: el.dataset.emoji });
    el.classList.remove('pop');
    void el.offsetWidth; // restart the little bounce
    el.classList.add('pop');
  },
  'to-tracklist'() { document.getElementById('tracklist')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
};

document.addEventListener('click', (e) => {
  // Any click counts as permission to play sound: the audio engine, both clip players, Spotify.
  ensureAudioGraph();
  unlockAudio();
  activateSpotify();
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  // Mouse/touch answers are handled on release (see below); a click only answers when it comes
  // from the keyboard (Enter/Space on a focused choice: detail is 0), so sliding off cancels.
  if (el.dataset.action === 'answer' && e.detail !== 0) return;
  const fn = actions[el.dataset.action];
  if (fn) fn(e, el);
});

// Answers count on release (your time is taken then). Slide off the button before releasing
// to cancel; a scroll that starts on a choice never answers. We remember which choice was
// pressed, not the button itself: other players' answers redraw the screen, and a plain
// click whose button was redrawn between press and release would be lost.
let press = null; // { id, x, y }
document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const el = e.target.closest('[data-action="answer"]');
  press = el ? { id: el.dataset.id, x: e.clientX, y: e.clientY } : null;
});
document.addEventListener('pointerup', (e) => {
  const p = press;
  press = null;
  if (!p) return;
  const el = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-action="answer"]');
  if (!el || el.dataset.id !== p.id) return; // released somewhere else: cancelled
  if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 24) return; // that was a scroll or a drag
  actions.answer(e, el);
});
document.addEventListener('pointercancel', () => { press = null; }); // the browser took over (scrolling)

// Pasting adds the songs right away (no button): the lobby re-renders whenever anyone
// changes anything, so text waiting in the box would be at risk.
let pasteTimer = null;
const DEEZER_LINK = /deezer\.com\/|link\.deezer\.com|deezer\.page\.link|dzr\.page\.link/i;

/** Empties the search box (an answer still on its way is then ignored). */
function clearFind() {
  clearTimeout(findTimer);
  Object.assign(S.find, { q: '', state: 'idle', results: [], error: null, seq: S.find.seq + 1 });
  render();
}

let findTimer = null;
const ANY_LINK = /https?:\/\/|spotify:|open\.spotify\.com|deezer\.com\//i;
const SPOTIFY_LIST = /spotify\.com\/\S*playlist\/|spotify:playlist:/i;
const SPOTIFY_SONG = /open\.spotify\.com\/\S*track\/|spotify:track:/i;

/** Typing in the search box: the results come a moment after the last key. */
function findTyped(q) {
  S.find.q = q;
  clearTimeout(findTimer);
  if (ANY_LINK.test(q)) return; // a link: added when pasted, or with Enter
  if (q.trim().length < 2) {
    if (S.find.state !== 'idle' || S.find.results.length || !q) clearFindResults();
    return;
  }
  findTimer = setTimeout(searchMusic, 350);
}

function clearFindResults() {
  Object.assign(S.find, { state: 'idle', results: [], error: null, seq: S.find.seq + 1 });
  render();
}

async function searchMusic() {
  const F = S.find;
  const seq = ++F.seq;
  F.state = 'loading';
  render();
  try {
    const res = await fetch(`/api/music-search?q=${encodeURIComponent(F.q.trim())}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `error ${res.status}`);
    if (F.seq !== seq) return; // typed on since
    Object.assign(F, { state: 'ready', results: body.results, error: null });
  } catch (e) {
    if (F.seq !== seq) return;
    Object.assign(F, { state: 'error', results: [], error: e.message });
  }
  render();
}

/** Any link in the search box goes where it belongs: Deezer, a Spotify playlist, or Spotify songs. */
function submitLink(text) {
  const F = S.find;
  Object.assign(F, { state: 'link', results: [], error: null });
  const seq = ++F.seq;
  const done = () => { if (F.seq === seq) clearFind(); };
  const tab = (name) => { S.musicTab = name; };
  if (SPOTIFY_LIST.test(text)) {
    tab('spotify');
    submitSpotifyLists(text, done);
    if (SPOTIFY_SONG.test(text)) submitSongs(text); // both kinds pasted together
  } else if (SPOTIFY_SONG.test(text)) {
    tab('paste');
    submitSongs(text, done);
  } else if (DEEZER_LINK.test(text)) {
    tab('deezer');
    submitDeezer(text, done);
  } else {
    clearFind();
    toast(/spotify/i.test(text)
      ? (/collection/.test(text)
        ? 'Liked Songs can’t be shared by link. Log in with Spotify, or copy the songs into the Paste tab.'
        : 'For Spotify, paste a playlist or a song link. To add an artist or an album, search for its name here.')
      : 'That link isn’t from Spotify or Deezer.', 6000);
    return;
  }
  render();
}

/** Spotify playlist links, one or several. */
function submitSpotifyLists(text, done) {
  socket.timeout(60000).emit('spotlist:add', { text }, (err, res) => {
    done?.();
    const added = (!err && res?.added) || [];
    const failed = (!err && res?.failed) || ['Spotify didn’t answer. Try again in a moment.'];
    const got = added.length === 1 ? `Added “${added[0]}” from Spotify` : added.length ? `Added ${added.length} playlists from Spotify` : '';
    const missed = failed.length ? (got ? `. ${plural(failed.length, 'link')} didn’t work: ${failed[0]}` : failed[0]) : '';
    toast(got + missed, missed ? 8000 : 4000);
    if (got) announce(got);
    render();
  });
}

function submitDeezer(text, done) {
  text = (text || '').trim();
  if (!text) return;
  // With a time limit: without an answer (connection lost), the button would stay on "Adding…".
  socket.timeout(30000).emit('deezer:add', { text }, (err, res) => {
    done?.();
    if (!err && res?.ok) {
      const msg = res.profile
        ? `Added ${res.profile}’s Deezer${res.added ? ` (${res.added} ticked)` : ''}. Tick any playlists you want.`
        : `Added “${res.added}” from Deezer`;
      toast(msg, 4000);
      announce(msg);
    } else {
      toast(res?.error || 'Couldn’t add that Deezer link.', 6000);
    }
    render();
  });
}

function submitPaste() {
  const text = (S.pasteDraft || '').trim();
  if (!text) return;
  if (DEEZER_LINK.test(text) && !/open\.spotify\.com|spotify:track:/.test(text)) {
    S.pasteDraft = '';
    return submitDeezer(text); // a Deezer link pasted in the Spotify box: handle it anyway
  }
  if (SPOTIFY_LIST.test(text)) {
    submitSpotifyLists(text); // and playlist links, alone or among the songs
    if (!SPOTIFY_SONG.test(text)) {
      S.pasteDraft = '';
      return;
    }
  }
  submitSongs(text, () => { S.pasteDraft = ''; });
}

function submitSongs(text, done) {
  socket.emit('pasted:add', { text }, (res) => {
    done?.();
    if (res?.ok) {
      toast(res.added ? `Added ${plural(res.added, 'song')} (${fmt(res.total)} in total)` : 'Those songs were already in your list.');
      announce(`Added ${res.added} songs.`);
    } else {
      toast(res?.error || 'Couldn’t add those songs.', 6000);
    }
    render();
  });
}

document.addEventListener('input', (e) => {
  if (e.target.id === 'filter') { S.filter = e.target.value; render(); }
  if (e.target.id === 'panel-filter' && S.panel) {
    S.panel.filter = e.target.value;
    $panel.querySelector('.panel-list').innerHTML = panelRows(S.panel);
    $panel.querySelector('.panel footer').innerHTML = panelFooter(S.panel);
  }
  if (e.target.id === 'paste') {
    S.pasteDraft = e.target.value;
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(submitPaste, 400);
  }
  if (e.target.id === 'music-find') {
    if (e.isComposing) S.find.q = e.target.value; // Japanese typed on a keyboard: searched once it's chosen
    else findTyped(e.target.value);
    // a whole link pasted: add it right away; typing waits for Enter
    if (e.inputType === 'insertFromPaste' && ANY_LINK.test(S.find.q)) {
      findTimer = setTimeout(() => submitLink(S.find.q), 400);
    }
  }
  if (e.target.id === 'set-rounds-custom') {
    S.roundsDraft = e.target.value;
    clearTimeout(roundsTimer);
    roundsTimer = setTimeout(() => submitRounds(S.roundsDraft), 700);
  }
  if (e.target.id === 'volume') {
    volume = Number(e.target.value);
    audio.volume = volume;
    SP.player?.setVolume(volume).catch(() => {});
    store.set('volume', volume);
  }
  if (e.target.id === 'code') e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '');
});

document.addEventListener('compositionend', (e) => { if (e.target.id === 'music-find') findTyped(e.target.value); });

document.addEventListener('change', (e) => {
  if (e.target.id === 'local-files' || e.target.id === 'local-folder') {
    addLocalFiles([...e.target.files]);
    e.target.value = '';
  }
});
// Files dropped on the Files tab.
document.addEventListener('dragover', (e) => {
  const zone = e.target.closest?.('[data-drop="local"]');
  if (!zone || !e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  zone.classList.add('over');
});
document.addEventListener('dragleave', (e) => e.target.closest?.('[data-drop="local"]')?.classList.remove('over'));
document.addEventListener('drop', (e) => {
  const zone = e.target.closest?.('[data-drop="local"]');
  if (!zone) return;
  e.preventDefault();
  zone.classList.remove('over');
  addLocalFiles([...(e.dataTransfer?.files || [])]);
});

document.addEventListener('keydown', (e) => {
  if (S.nightOpen && e.key === 'Escape') { closeNightResult(); return; }
  if (S.panel && e.key === 'Escape') { closeList(); return; }
  // A key press also counts as permission to play sound.
  ensureAudioGraph();
  unlockAudio();
  activateSpotify();
  if (e.key === 'Enter' && e.target.id === 'set-rounds-custom') {
    submitRounds(e.target.value);
    return;
  }
  if (e.key === 'Enter' && e.target.id === 'music-find' && !e.isComposing) {
    clearTimeout(findTimer);
    S.find.q = e.target.value;
    if (ANY_LINK.test(S.find.q)) submitLink(S.find.q);
    else if (S.find.q.trim().length >= 2) searchMusic();
    return;
  }
  if (e.key === 'Enter' && (e.target.id === 'code' || e.target.id === 'name')) {
    // Join tab: from the name, go on to the code first. Create tab (or an invite link): go.
    const code = document.getElementById('code');
    if (e.target.id === 'name' && code && !code.value.trim()) return code.focus();
    (document.querySelector('[data-action="join"]') || document.querySelector('[data-action="create"]'))?.click();
  }
  // 1-6 / A-F to answer
  const g = S.room?.game;
  if (g?.phase === 'question' && !g.myChoice && !/INPUT|TEXTAREA/.test(e.target.tagName)) {
    const idx = e.key.length !== 1 ? -1 : '123456'.includes(e.key) ? '123456'.indexOf(e.key) : 'abcdef'.indexOf(e.key.toLowerCase());
    const c = g.choices[idx];
    if (c) document.querySelector(`[data-action="answer"][data-id="${c.id}"]`)?.click();
  }
});

// ---------------------------------------------------------------- socket

socket.on('room:state', (st) => {
  // Rough clock until the round trips have measured it properly (see syncClock).
  if (!clock.synced) S.offset = st.serverNow - Date.now();
  const prev = S.room;
  // Clips from players' files come as paths on this game ("/media/…"): compared with audio.src later.
  if (st.game) for (const k of ['audio', 'nextAudio']) if (st.game[k]) st.game[k] = new URL(st.game[k], location.href).href;
  // Another room (or none): its own conversation (the history comes right after).
  if (prev?.code !== st.code) {
    S.chat = [];
    S.chatUnread = 0;
    renderChatList();
  }
  // Joining a room whose night already ended: its champion isn't news to us.
  if (st.nightResult && prev?.code !== st.code) S.nightJoinedAt = `${st.code}:${st.nightResult.id}`;
  S.room = st;
  announceChanges(prev, st);
  syncAudio();
  render();
  onTransition(prev, st);
  renderNightResult();
});

// The server measures our network delay (to be fair with answer times): answer at once.
socket.on('net:ping', (ack) => { if (typeof ack === 'function') ack(); });

// Reactions float up everyone's screen, in their own layer (re-renders don't touch them).
const $react = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'react-root' }));
$react.setAttribute('aria-hidden', 'true');
// "Mia added … to their liked songs": a banner at the top of everyone's screen, one at a time.
const $liked = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'liked-root' }));
$liked.setAttribute('aria-hidden', 'true'); // read out by announce()
const likedQueue = [];
const LIKED_MS = 4000;
const LIKED_SHORT_MS = 2200; // when others are waiting behind it

function showLiked() {
  if ($liked.firstChild || !likedQueue.length) return;
  const { p, title } = likedQueue.shift();
  const ms = likedQueue.length ? LIKED_SHORT_MS : LIKED_MS;
  const mine = p.id === S.room?.you;
  const short = title.length > 60 ? `${title.slice(0, 58).trimEnd()}…` : title;
  // The hearts come out all along the bottom edge and spread downwards: above, they'd leave the screen.
  const hearts = Array.from({ length: 14 }, (_, i) => {
    const at = (i + Math.random()) / 14; // 0: left end, 1: right end
    return `<i class="liked-bit" style="left:${Math.round(6 + at * 88)}%;--x:${Math.round((at - 0.5) * 90)}px;--y:${Math.round(40 + Math.random() * 75)}px;font-size:${Math.round(14 + Math.random() * 12)}px">♥</i>`;
  }).join('');
  $liked.innerHTML = `${hearts}<div class="liked-banner" style="--ms:${ms}ms">${avatar(p, 'liked-who')}
    <span class="liked-text"><b style="color:${colorOf(p.id)}">${mine ? 'You' : esc(p.name)}</b> added <strong>${esc(short)}</strong> to ${mine ? 'your' : 'their'} liked songs</span><span class="liked-heart">♥</span></div>`;
  // A timer, not the end of the animation: a tab in the background may never send that.
  setTimeout(() => { $liked.innerHTML = ''; showLiked(); }, ms);
}

socket.on('room:liked', ({ from, title } = {}) => {
  const p = S.room?.players.find((x) => x.id === from);
  if (!p || !title || document.hidden) return;
  likedQueue.push({ p, title: String(title) });
  if (from !== S.room.you) announce(`${p.name} added ${title} to their liked songs.`); // our own save is already read out
  showLiked();
});

// ---- chat: one conversation per room, in the lobby's chat card or a box at the bottom right ----
// One element for the whole visit, moved between the two places: what you're typing and where
// you scrolled stay put when the screen redraws.
S.chat = [];
S.chatUnread = 0;
// The in-game box: as the player last left it (minimized stays minimized, also after a reload or
// the next time they play); the first time, open on big screens.
S.chatOpen = store.get('chat-open', matchMedia('(min-width: 1100px)').matches);
S.chatWhere = null;
const $chatDock = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'chat-dock', hidden: true }));
const $chat = Object.assign(document.createElement('section'), { className: 'chat' });
$chat.setAttribute('aria-label', 'Chat');
$chat.innerHTML = `
  <div class="chat-head row"><h2 class="h3">Chat</h2><span class="spacer"></span>
    <button type="button" class="chat-hide" data-action="chat-toggle" aria-label="Hide the chat" title="Hide the chat">–</button></div>
  <ol class="chat-list" aria-live="polite" aria-label="Messages"></ol>
  <form class="chat-form" autocomplete="off">
    <input id="chat-input" class="input" maxlength="300" placeholder="Say something…" aria-label="Message to everyone in the room">
    <button class="btn btn-small btn-primary" type="submit">Send</button>
  </form>`;
const $chatList = $chat.querySelector('.chat-list');
const $chatFab = Object.assign(document.createElement('button'), { type: 'button', className: 'chat-fab' });
$chatFab.dataset.action = 'chat-toggle';
$chat.querySelector('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $chat.querySelector('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  socket.emit('chat:say', { text });
  input.value = '';
});

function renderChatList() {
  const atBottom = $chatList.scrollHeight - $chatList.scrollTop - $chatList.clientHeight < 40;
  $chatList.innerHTML = S.chat.length
    ? S.chat.map((m) => `<li class="chat-msg ${m.from === S.room?.you ? 'mine' : ''}"><b style="color:${colorOf(m.from)}">${esc(m.name)}</b> ${esc(m.text)}</li>`).join('')
    : '<li class="chat-empty muted small">No messages yet. Say hi 👋</li>';
  if (atBottom || S.chatJump) $chatList.scrollTop = $chatList.scrollHeight;
  S.chatJump = false;
  $chatFab.innerHTML = `💬${S.chatUnread ? `<span class="chat-badge">${S.chatUnread > 99 ? '99+' : S.chatUnread}</span>` : ''}`;
  $chatFab.setAttribute('aria-label', S.chatUnread ? `Open the chat, ${plural(S.chatUnread, 'new message')}` : 'Open the chat');
}

/** Where the chat goes: the lobby's chat card, a box at the bottom right otherwise, or nowhere outside a room. */
function placeChat(scroll = null) {
  const r = S.room;
  const slot = r?.state === 'lobby' ? $app.querySelector('#chat-slot') : null;
  const where = !r ? null : slot ? 'lobby' : S.chatOpen ? 'dock' : 'fab';
  $chatDock.hidden = !r || where === 'lobby';
  $chat.classList.toggle('floating', where === 'dock');
  if (where === 'lobby') slot.append($chat);
  else if (where === 'dock') $chatDock.append($chat);
  else $chat.remove();
  if (where === 'fab') $chatDock.append($chatFab);
  else $chatFab.remove();
  // Same place as before: the same scroll. Somewhere new: the latest messages.
  if (where !== S.chatWhere) S.chatJump = true;
  else if (scroll != null) $chatList.scrollTop = scroll;
  S.chatWhere = where;
  if (S.chatJump) renderChatList();
}

socket.on('chat:history', (list) => {
  S.chat = Array.isArray(list) ? list.slice(-200) : [];
  S.chatUnread = 0;
  S.chatJump = true;
  renderChatList();
});
socket.on('room:chat', (m) => {
  if (!m?.text) return;
  S.chat.push(m);
  if (S.chat.length > 200) S.chat.shift();
  const mine = m.from === S.room?.you;
  if (!mine && S.chatWhere === 'fab') S.chatUnread += 1;
  if (mine) S.chatJump = true;
  renderChatList();
});
renderChatList();

socket.on('room:reaction', ({ from, emoji } = {}) => {
  if (S.room?.state !== 'playing' || !S.room.game?.reactions?.some(([e]) => e === emoji)) return;
  const p = S.room.players.find((x) => x.id === from);
  const el = document.createElement('div');
  el.className = 'reaction-float';
  // Anywhere across the screen; drifting towards the middle near an edge, so the name stays on screen.
  const x = Math.random();
  el.style.left = `clamp(76px, ${(x * 100).toFixed(1)}%, calc(100% - 76px))`;
  el.style.setProperty('--drift', `${Math.round((Math.random() - x) * 80)}px`);
  el.style.setProperty('--c', p ? colorOf(p.id) : 'var(--lime)');
  el.innerHTML = `<span class="e">${esc(emoji)}</span>${p ? `<span class="n">${esc(p.name)}</span>` : ''}`;
  el.addEventListener('animationend', () => el.remove());
  $react.append(el);
});

socket.on('connect', () => {
  syncClock();
  // After a dropped connection, rejoin the same room (the server keeps our seat and score).
  if (S.room) joinRoom(S.room.code, S.me.name);
});

socket.on('room:kicked', () => {
  S.room = null;
  likedQueue.length = 0;
  S.pendingCode = null;
  S.joinError = 'The host removed you from that room.';
  history.replaceState(null, '', '/');
  syncAudio();
  render();
  toast('The host removed you from the room', 5000);
  announce('The host removed you from the room.');
});

socket.on('connect_error', () => toast('Connection lost, retrying…'));

// ---------------------------------------------------------------- boot

/**
 * Remembered players. Coming back from the relay's remember page (#ew_remember=<key>): hand the
 * key to the host, which puts back what it remembers (Spotify login, name, Deezer music).
 * Otherwise, on the first visit of this browser session, go and get the key (a half-second trip,
 * once per tab). Returns true when the page is leaving for it.
 */
async function resumeRememberedLogin() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('ew_remember')) {
    const key = hash.get('ew_remember');
    history.replaceState(null, '', location.pathname + location.search);
    if (key && key !== 'none') {
      const res = await fetch('/api/remember', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) })
        .then((r) => r.json())
        .catch(() => ({}));
      if (res.ok) await refreshMe();
    }
    return false;
  }
  const rem = S.me?.remember;
  if (!rem || rem.origin !== location.origin) return false;
  try {
    if (sessionStorage.getItem('ew-remember-asked')) return false;
    sessionStorage.setItem('ew-remember-asked', '1');
  } catch {
    return false; // no storage: don't risk going round in circles
  }
  // Only go if that page is really there (no internet, GitHub down, Pages turned off: a 404 counts
  // as missing too): just play without the detour. GitHub Pages allows reading the status (CORS *).
  const reachable = await fetch(rem.page, { cache: 'no-store', signal: AbortSignal.timeout(2500) }).then((r) => r.ok, () => false);
  if (!reachable) return false;
  const url = new URL(rem.page);
  url.search = new URLSearchParams({ host: rem.host, origin: rem.origin, sig: rem.sig, return: location.href }).toString();
  location.replace(url.href);
  return true;
}

(async function init() {
  await refreshMe();
  S.me ||= { name: '', spotify: null, spotifyConfigured: false };
  if (await resumeRememberedLogin()) return;

  const qs = new URLSearchParams(location.search);
  S.loginProblem = qs.get('spotify_why');
  if (qs.get('spotify_error') && S.loginProblem !== 'not-listed') toast(qs.get('spotify_error'), 6000);
  // ?debug: a handle for checking sound timing from the browser console.
  if (qs.has('debug')) window.earwormDebug = { S, clock, socket, SP, now, roundStart, clipTarget, get audio() { return audio; }, get playingKey() { return playingKey; }, get actx() { return actx; } };
  if (location.search) history.replaceState(null, '', location.pathname);

  socket.connect();
  initSpotifyPlayer();
  dzAutoConnect();
  const m = location.pathname.match(/^\/r\/([A-Za-z]{4})\/?$/);
  if (m) {
    const code = m[1].toUpperCase();
    const canPlay = !!(S.me.spotify || S.me.name);
    if (canPlay) joinRoom(code, S.me.name);
    else S.pendingCode = code;
  }
  render();

  // Album covers for the home wall and the Top Charts tile.
  fetch('/api/covers').then((r) => r.json()).then((urls) => {
    if (!Array.isArray(urls) || !urls.length) return;
    S.covers = urls;
    document.body.prepend(coverWall(urls));
    if (S.room?.state === 'lobby') render();
  }).catch(() => {});
})();
