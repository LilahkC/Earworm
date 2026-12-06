/* global io */
// Earworm client: renders whatever `room:state` the server sends, plus the home screen.
import { Turntable, Ambient, PALETTE, confetti, countUp, coverColor, coverWall, flip } from './fx.js';

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const $soundPrompt = document.getElementById('sound-prompt');
const socket = io({ autoConnect: false });

const S = {
  me: null, // { playerId, name, spotify, spotifyConfigured }
  room: null, // latest room:state
  library: null, // { likedTotal, playlists }
  libraryState: 'idle', // idle | loading | ready | error
  filter: '',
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

/** ♥ Save to your Spotify Liked Songs (Spotify players), or open it in Spotify (everyone else). */
function saveButton(t, index, small = false) {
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

/** At the reveal: who clicked first (right or wrong), and the fastest right answer if that's someone else. */
function firstLine(players, results) {
  const order = byAnswerOrder(players);
  if (!order.length) return '<div class="first-line small muted">Nobody answered this one.</div>';
  const first = order[0];
  const right = results[first.id]?.correct;
  const fastestRight = order.find((p) => results[p.id]?.correct);
  return `<div class="first-line">
    <span class="first-chip ${right ? 'ok' : 'no'}">⚡ First: <b>${esc(first.name)}</b> ${secs(first.answerMs)} ${right ? '✓' : '✗'}</span>
    ${!right && fastestRight ? `<span class="first-chip ok">Fastest right answer: <b>${esc(fastestRight.name)}</b> ${secs(fastestRight.answerMs)}</span>` : ''}
    ${order.filter((p) => results[p.id]?.sixSeven).map((p) => `<span class="first-chip six-seven">6.7 s! <b>${esc(p.name)}</b> ×1.5</span>`).join('')}
  </div>`;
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
const isHost = () => S.room && S.room.hostId === S.room.you;
const logo = () => `<a class="logo" href="/" data-action="home"><span class="logo-disc" aria-hidden="true"></span>Earworm</a>`;

function sourceSummary(p) {
  const own = [];
  if (p.pasted?.count) own.push(plural(p.pasted.count, 'pasted song'));
  if (p.deezer?.picks?.length) own.push(`${plural(p.deezer.picks.length, 'Deezer list')}`);
  if (!p.spotify) return own.length ? `Guest · ${own.join(' + ')} · ~${fmt(p.estimate)} songs` : 'Guest · no songs added yet';
  const parts = own;
  if (p.sources.liked) parts.push('Liked Songs');
  if (p.sources.playlists.length) parts.push(plural(p.sources.playlists.length, 'playlist'));
  if (!parts.length) return 'Spotify linked · nothing picked yet';
  return `${parts.join(' + ')} · ~${fmt(p.estimate)} songs`;
}

// ---------------------------------------------------------------- views

const loginHref = () => `/login?return=${encodeURIComponent(S.pendingCode ? `/r/${S.pendingCode}` : location.pathname)}`;

function homeCard() {
  const me = S.me;
  if (!me?.spotifyConfigured && me?.host && !S.skipSetup) return viewSetup();
  if (me?.spotifyConfigured && !me.spotify) return viewLogin();
  return viewPlay();
}

/** Spotify login gate: the first time. After that, the host remembers you (until you log out). */
function viewLogin() {
  const code = S.pendingCode;
  return `<section class="card join-card glass">
    <div class="tt-slot tt-home" data-turntable></div>
    <div style="text-align:center">
      <h2 style="font-size:1.6rem">${code ? `Join room ${esc(code)}` : 'Let’s play'}</h2>
      <p class="muted small" style="margin:8px 0 0">Log in with Spotify to bring your playlists and liked songs. Log in once: next time, the host’s link logs you in by itself. “Log out” makes the host forget you.</p>
    </div>
    <a class="btn btn-spotify btn-big" href="${loginHref()}">${spotifyIcon()} Log in with Spotify</a>
    ${S.joinError ? `<div class="notice">${esc(S.joinError)}</div>` : ''}
    <div class="or">or play without Spotify</div>
    <input class="input" id="name" maxlength="20" autocomplete="off" placeholder="Your name" aria-label="Your name" value="${esc(S.me?.name || '')}">
    ${code
      ? `<button class="btn" data-action="join" data-code="${esc(code)}">Join room ${esc(code)} as a guest</button>`
      : `<div class="join-row">
          <input class="input input-code" id="code" maxlength="4" placeholder="CODE" autocomplete="off" spellcheck="false" aria-label="Room code">
          <button class="btn" data-action="join">Join</button>
        </div>
        <button class="btn btn-ghost btn-small" data-action="create">Create a room as a guest</button>`}
    <p class="small muted" style="margin:0;text-align:center">Guests add music from Deezer, or by copy-paste from Spotify, once in the room.</p>
  </section>`;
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
  <div class="topbar">${logo()}</div>
  <div class="home">
    ${heroHtml()}
    ${homeCard()}
  </div>`;
}

function heroHtml() {
  return `
    <section class="hero">
      <h1>Name that tune.<br><em class="shimmer" style="${phaseDelay(6000)}">Blend</em> your libraries.</h1>
      <p>Everyone logs in with Spotify, picks playlists or liked songs, and the game mixes it all into one guess-the-song showdown. Hear the song, pick the title, faster answers score more.</p>
      <ul>
        <li><span class="dot" style="background:var(--lime)"></span><span><b>Live rooms</b> · <span class="muted">share a 4-letter code, everyone hears the same song at the same time.</span></span></li>
        <li><span class="dot" style="background:var(--spotify)"></span><span><b>Spotify or Deezer</b> · <span class="muted">your playlists and liked songs become the quiz, full songs with Spotify Premium.</span></span></li>
        <li><span class="dot" style="background:var(--coral)"></span><span><b>The blend</b> · <span class="muted">every player gets the same number of rounds, in random order.</span></span></li>
      </ul>
    </section>`;
}

function viewPlay() {
  const me = S.me;
  const name = me?.name || '';
  const code = S.pendingCode || '';
  return `
    <section class="card join-card glass">
      <div class="tt-slot tt-home" data-turntable></div>
      <div>
        <label class="label" for="name">Your name</label>
        <input class="input" id="name" maxlength="20" autocomplete="nickname" placeholder="What should we call you?" value="${esc(name)}" style="margin-top:8px">
      </div>
      ${code ? `
        <button class="btn btn-primary btn-big" data-action="join" data-code="${esc(code)}">Join room ${esc(code)}</button>
        <button class="btn btn-ghost" data-action="forget-code">Create my own room instead</button>
      ` : `
        <button class="btn btn-primary btn-big" data-action="create">Create a room</button>
        <div class="or">or join friends</div>
        <div class="join-row">
          <input class="input input-code" id="code" maxlength="4" placeholder="CODE" autocomplete="off" spellcheck="false" aria-label="Room code">
          <button class="btn" data-action="join">Join</button>
        </div>
      `}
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

function viewLobby() {
  const r = S.room;
  const me = myPlayer();
  const host = isHost();
  const hostName = r.players.find((p) => p.id === r.hostId)?.name || 'the host';
  return `
  <div class="topbar">${logo()}<span class="spacer"></span><button class="btn btn-small btn-ghost" data-action="leave">Leave room</button></div>
  ${r.notice ? `<div class="notice" style="margin-bottom:16px">${esc(r.notice)}</div>` : ''}
  ${hostBanner()}
  ${pauseBanner(r)}
  <h1 class="sr-only">Room ${esc(r.code)}: lobby</h1>
  <div class="lobby">
    <div class="lobby-side">
      <section class="card code-card glass">
        <div class="label">Room code</div>
        <div class="code-tiles" aria-label="${esc(r.code.split('').join(' '))}">${[...r.code].map((ch, i) => `<span aria-hidden="true" style="${phaseDelay(2400, i * 0.18)}">${esc(ch)}</span>`).join('')}</div>
        <button class="btn btn-small" data-action="copy-link">Copy invite link</button>
      </section>
      <section class="card glass">
        <h2 class="h3">Players (${r.players.filter((p) => p.connected).length})</h2>
        <ul class="player-list">
          ${r.players.map((p) => `
            <li class="player ${p.connected ? '' : 'offline'} ${isNew(`p${r.code}`, p.id) ? 'pop' : ''}" style="--pc:${colorOf(p.id)}">
              ${avatar(p)}
              <div class="meta">
                <div class="name">${esc(p.name)}
                  ${p.id === r.hostId ? '<span class="badge host">Host</span>' : ''}
                  ${p.id === r.you ? '<span class="badge you">You</span>' : ''}
                  ${p.connected && p.id !== r.hostId ? (p.ready ? '<span class="badge ready">✓ Ready</span>' : '<span class="badge not-ready">Not ready</span>') : ''}
                  ${p.audio === 'spotify'
                    ? '<span class="badge spotify" title="Plays full songs through Spotify">Full songs</span>'
                    : p.audio === 'deezer' ? '<span class="badge deezer" title="Plays full songs in their Deezer tab">Full songs · Deezer</span>'
                    : p.spotify ? '<span class="badge" title="Hears 30-second clips">Clips</span>' : ''}
                </div>
                <div class="src">${p.connected ? esc(sourceSummary(p)) : 'Reconnecting…'}</div>
                ${p.known ? `<div class="src known" title="Songs of ${esc(p.name)}’s library read so far, to show who has each song">🔎 ${fmt(p.known)} songs of their library known</div>` : ''}
              </div>
              ${kickButton(p)}
            </li>`).join('')}
        </ul>
      </section>
    </div>
    <div class="lobby-main">
      ${viewBlend(r, host, hostName)}
      ${me?.spotify ? viewMyMusic(me) + viewDeezer(me) : viewDeezer(me) + viewMyMusic(me) /* guests: Deezer is the easy way */}
    </div>
  </div>`;
}

/** Players without a Spotify login add their songs by copy-paste from the Spotify app. */
function viewPasteBox(me) {
  if (!S.me?.spotifyConfigured) {
    return `<section class="card stack glass">
      <h2 class="h3">Your music</h2>
      <p class="muted small" style="margin:6px 0 0">Spotify isn’t set up on this game yet, so it uses the Top Charts.</p>
    </section>`;
  }
  const p = me?.pasted;
  const status = !p ? '' : {
    pending: 'Looking up your songs…',
    loading: 'Looking up your songs…',
    waiting: 'Looking up your songs…',
    ready: `${plural(p.count, 'song')} in the blend`,
    error: `Couldn’t look these songs up (${p.reason || 'unknown reason'}). Try pasting them again.`,
  }[p.status];
  return `<section class="card glass">
    <div class="row"><h2 class="h3">Your music</h2><span class="spacer"></span><span class="small muted">${me ? esc(sourceSummary(me)) : ''}</span></div>
    <p class="muted small" style="margin:6px 0 10px">Add your liked songs or any playlist by copy-paste:</p>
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
        <button class="btn btn-small btn-ghost" data-action="paste-clear">Remove</button>
      </div>` : ''}
    <p class="small muted" style="margin:10px 0 0">Paste several times to add more playlists. Phones can’t copy whole lists, so use a computer.
      ${`<a href="${loginHref()}">Log in with Spotify</a> instead if your account is on the game’s list.`}</p>
  </section>`;
}

/** Deezer: public profile (Loved tracks + playlists), playlist or album links. No login. */
function viewDeezer(me) {
  const d = me?.deezer;
  const picked = new Set((d?.picks || []).map((x) => x.id));
  const fromProfile = new Set((d?.available || []).map((x) => x.id));
  const extra = (d?.picks || []).filter((x) => !fromProfile.has(x.id)); // pasted playlist/album links
  const row = (x) => `
    <button type="button" role="checkbox" aria-checked="${picked.has(x.id)}" id="dz-${esc(x.id)}" class="source ${picked.has(x.id) ? 'on' : ''}" data-action="deezer-toggle" data-id="${esc(x.id)}">
      ${x.loved ? '<span class="cover dz-loved" aria-hidden="true">♥</span>' : x.image ? `<img class="cover" src="${esc(x.image)}" alt="" loading="lazy">` : '<span class="cover" aria-hidden="true">♫</span>'}
      <span class="meta"><span class="t">${esc(x.name)}</span><span class="s">${fmt(x.total)} songs${x.kind === 'album' ? ' · album' : ''}</span></span>
      <span class="check" aria-hidden="true"></span>
    </button>`;
  return `<section class="card glass deezer-card">
    <div class="row">
      <h2 class="h3"><span class="dz-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span> Deezer</h2>
      <span class="spacer"></span><span class="small muted">no login needed</span>
    </div>
    ${d?.profile ? `<div class="dz-profile">
        ${d.profile.image ? `<img class="avatar" src="${esc(d.profile.image)}" alt="">` : ''}
        <span class="spacer"><span class="small muted">Deezer profile</span><b style="display:block">${esc(d.profile.name)}</b></span>
        <button class="btn btn-small btn-ghost" data-action="deezer-clear">Remove</button>
      </div>` : `<p class="muted small" style="margin:6px 0 0">Paste your <b>Deezer profile link</b> to add your Loved tracks and playlists, or any <b>playlist or album link</b>.
        In the Deezer app: your profile → Share → Copy link.</p>`}
    <input class="input" id="deezer-link" style="margin-top:12px" placeholder="${d?.profile ? 'Add another Deezer playlist or album link' : 'https://www.deezer.com/profile/…'}" aria-label="Deezer profile, playlist or album link" value="${esc(S.deezerDraft || '')}" autocomplete="off" spellcheck="false">
    ${(d?.available?.length || extra.length) ? `<div class="source-list">${[...(d?.available || []), ...extra].map(row).join('')}</div>` : ''}
    ${!d?.profile && extra.length ? `<button class="btn btn-small btn-ghost" data-action="deezer-clear" style="margin-top:8px">Remove all Deezer lists</button>` : ''}
    ${S.me?.remembering && (d?.profile || extra.length) ? '<p class="small muted" style="margin:8px 0 0">Saved for next time: on this host’s next games, your Deezer music is back by itself. “Remove” forgets it.</p>' : ''}
    ${SP.ready ? '' : deezerFullSongs()}
  </section>`;
}

/** Full songs through the player's own Deezer account (the Earworm extension). */
function deezerFullSongs() {
  const box = (body) => `<div class="dz-full">${body}</div>`;
  if (IS_MOBILE) return '';
  if (!DZ.ext) {
    return box(`<b>🎧 Full songs with your Deezer account</b>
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

function viewMyMusic(me) {
  if (!me?.spotify) return viewPasteBox(me);
  const src = me.sources;
  const lib = S.library;
  let body;
  if (S.libraryState === 'loading' || S.libraryState === 'idle') body = `<p class="muted small">Loading your library…</p>`;
  else if (S.libraryState === 'error') body = `<div class="notice">Couldn’t load your Spotify library${S.libraryError ? ` (${esc(S.libraryError)})` : ''}. <button class="btn btn-small" data-action="reload-library">Retry</button></div>`;
  else {
    const f = S.filter.trim().toLowerCase();
    const pls = lib.playlists.filter((p) => !f || p.name.toLowerCase().includes(f) || p.owner.toLowerCase().includes(f));
    const selected = new Set(src.playlists.map((p) => p.id));
    body = `
      ${lib.playlists.length > 8 ? `<input class="input" id="filter" placeholder="Search your playlists" aria-label="Search your playlists" value="${esc(S.filter)}" style="margin-top:12px">` : ''}
      <div class="source-list">
        ${!f ? `<button type="button" role="checkbox" aria-checked="${src.liked}" id="src-liked" class="source ${src.liked ? 'on' : ''}" data-action="toggle-liked">
          <span class="cover liked" aria-hidden="true">♥</span>
          <span class="meta"><span class="t">Liked Songs</span><span class="s">${lib.likedTotal == null ? 'Your saved tracks' : `${fmt(lib.likedTotal)} songs`}</span></span>
          <span class="check" aria-hidden="true"></span>
        </button>` : ''}
        ${pls.map((p) => `
          <button type="button" role="checkbox" aria-checked="${selected.has(p.id)}" id="src-${esc(p.id)}" class="source ${selected.has(p.id) ? 'on' : ''}" data-action="toggle-playlist" data-id="${esc(p.id)}">
            ${p.image ? `<img class="cover" src="${esc(p.image)}" alt="" loading="lazy">` : `<span class="cover" aria-hidden="true">♫</span>`}
            <span class="meta"><span class="t">${esc(p.name)}</span><span class="s">${p.total == null ? '' : `${fmt(p.total)} songs · `}${esc(p.owner)}</span></span>
            <span class="check" aria-hidden="true"></span>
          </button>`).join('')}
        ${!pls.length && f ? `<p class="muted small">No playlist matches “${esc(S.filter)}”.</p>` : ''}
        ${!lib.playlists.length ? `<p class="muted small">No playlists found on your account.</p>` : ''}
      </div>`;
  }
  return `<section class="card glass">
    <div class="row"><h2 class="h3">Your music</h2><span class="spacer"></span><span class="small muted">${esc(sourceSummary(me))}</span></div>
    ${playbackStatus()}
    ${body}
  </section>`;
}

function playbackStatus() {
  const sp = S.me?.spotify;
  const relogin = `<a class="btn btn-spotify btn-small" href="/login?return=${encodeURIComponent(location.pathname)}">Reconnect Spotify</a>`;
  if (!sp) return '';
  if (!sp.streaming) return `<div class="notice info row" style="margin-top:12px"><span class="spacer">Reconnect Spotify once to allow full-song playback.</span>${relogin}</div>`;
  if (sp.premium === false) return `<p class="small muted" style="margin:8px 0 0">Full songs need Spotify Premium, so you’ll hear 30-second clips.</p>`;
  if (SP.status === 'ready') return `<p class="small" style="margin:8px 0 0;color:var(--spotify)">🎧 Full songs play through Spotify in this tab.</p>`;
  if (SP.status === 'loading') return `<p class="small muted" style="margin:8px 0 0">Starting the Spotify player…</p>`;
  if (SP.error) {
    const fix = /reconnect/i.test(SP.error) ? relogin : '';
    return `<div class="notice info row" style="margin-top:12px"><span class="spacer">${esc(SP.error)}</span>${fix}</div>`;
  }
  return '';
}

/** The mix as a wall of covers: every picked playlist, framed in its owner's color. */
function blendMosaic(r, contributors, useCharts) {
  const tiles = [];
  for (const p of contributors) {
    const owner = esc(p.name);
    for (const x of p.deezer?.picks || []) {
      tiles.push(`<div class="tile ${x.loved ? 'dz-loved' : ''}" style="--pc:${colorOf(p.id)}" title="“${esc(x.name)}” from ${owner}’s Deezer">
        ${x.loved ? '<span aria-hidden="true">♥</span>' : x.image ? `<img src="${esc(x.image)}" alt="" loading="lazy">` : '<span aria-hidden="true">♫</span>'}
        <b class="tile-count dz">Deezer</b><em>${owner}</em></div>`);
    }
    if (p.pasted?.count) {
      tiles.push(`<div class="tile pasted" style="--pc:${colorOf(p.id)}" title="${fmt(p.pasted.count)} songs pasted by ${owner}">
        ${p.pasted.image ? `<img src="${esc(p.pasted.image)}" alt="" loading="lazy">` : '<span aria-hidden="true">📋</span>'}
        <b class="tile-count">${fmt(p.pasted.count)}</b><em>${owner}</em></div>`);
    }
    if (p.sources.liked) {
      tiles.push(`<div class="tile liked" style="--pc:${colorOf(p.id)}" title="${owner}’s Liked Songs"><span aria-hidden="true">♥</span><em>${owner}</em></div>`);
    }
    for (const pl of p.sources.playlists) {
      tiles.push(`<div class="tile" style="--pc:${colorOf(p.id)}" title="“${esc(pl.name)}” from ${owner}">
        ${pl.image ? `<img src="${esc(pl.image)}" alt="" loading="lazy">` : '<span aria-hidden="true">♫</span>'}<em>${owner}</em></div>`);
    }
  }
  if (useCharts) {
    const mini = S.covers.slice(0, 4);
    tiles.push(`<div class="tile charts" style="--pc:${CHART_COLOR}" title="Top Charts">
      ${mini.length === 4 ? `<div class="mini">${mini.map((u) => `<img src="${esc(u)}" alt="" loading="lazy">`).join('')}</div>` : '<span aria-hidden="true">★</span>'}<em>Top 100</em></div>`);
  }
  const shown = tiles.slice(0, 15);
  const more = tiles.length - shown.length;
  return `<div class="mosaic" role="img" aria-label="${tiles.length} sources in the mix">${shown.join('')}${more > 0 ? `<div class="tile more">+${more}</div>` : ''}</div>`;
}

/** Any number of rounds, typed by the host (the buttons are quick picks). */
function roundsBox(r, host) {
  const custom = !ROUND_OPTIONS.includes(r.settings.rounds);
  const typing = document.activeElement?.id === 'set-rounds-custom' && S.roundsDraft != null;
  const value = typing ? S.roundsDraft : custom ? r.settings.rounds : '';
  return `<input type="number" id="set-rounds-custom" class="rounds-custom ${custom ? 'on' : ''}" min="1" max="${MAX_ROUNDS}" step="1" inputmode="numeric"
    value="${esc(String(value))}" placeholder="…" ${host ? '' : 'disabled'} aria-label="Other number of rounds, 1 to ${MAX_ROUNDS}" title="Any number from 1 to ${MAX_ROUNDS}">`;
}

let roundsTimer = null;
function submitRounds(text) {
  clearTimeout(roundsTimer);
  if (String(text).trim() === '') return;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ROUNDS) return toast(`Pick a number of rounds from 1 to ${MAX_ROUNDS}.`);
  if (n !== S.room?.settings.rounds) socket.emit('settings:set', { rounds: n });
}

/** Host: "Start game", only once everyone else said they're ready. Others: their own Ready button. */
function startRow(r, host, hostName, here) {
  const waiting = here.filter((p) => p.id !== r.hostId && !p.ready);
  if (host) {
    const names = waiting.map((p) => esc(p.name)).join(', ');
    return `<div class="start-row">
      <button class="btn btn-primary btn-big ${waiting.length ? '' : 'btn-glow'}" data-action="start" ${waiting.length ? 'disabled aria-disabled="true"' : ''}>▶ Start game</button>
      <span class="muted small">${here.length < 2
        ? 'Share the code. Or play solo to warm up.'
        : waiting.length
          ? `Waiting for ${names} to be ready…`
          : 'Everyone is ready!'}</span>
    </div>`;
  }
  const me = here.find((p) => p.id === r.you);
  const ready = !!me?.ready;
  const others = waiting.filter((p) => p.id !== r.you).length;
  return `<div class="start-row">
    <button class="btn btn-big ${ready ? 'btn-ready on' : 'btn-primary btn-glow'}" data-action="ready" data-value="${!ready}" aria-pressed="${ready}">${ready ? '✓ Ready' : 'I’m ready'}</button>
    <span class="muted small">${ready
      ? (others ? `Waiting for ${plural(others, 'more player')} to be ready, then ${esc(hostName)} starts the game. Click again if you’re not ready anymore.` : `Everyone is ready. Waiting for ${esc(hostName)} to start the game…`)
      : 'Click when you’re ready. The host can start once everyone is.'}</span>
  </div>`;
}

function viewBlend(r, host, hostName) {
  const contributors = r.players.filter((p) => (p.spotify && (p.sources.liked || p.sources.playlists.length)) || p.pasted?.count || p.deezer?.picks?.length);
  const parts = contributors.map((p) => ({ id: p.id, name: p.name, n: p.estimate }));
  const useCharts = r.settings.charts || !contributors.length;
  if (useCharts) parts.push({ id: 'charts', name: 'Top Charts', n: 100 });
  const dis = host ? '' : 'disabled';
  const seg = (key, label, opts, text = (o) => o) => `<div class="seg" role="group" aria-label="${label}">${opts.map((o) => `<button ${dis} id="set-${key}-${o}" aria-pressed="${r.settings[key] === o}" class="${r.settings[key] === o ? 'on' : ''}" data-action="setting" data-key="${key}" data-value="${o}">${text(o)}</button>`).join('')}</div>`;
  const tog = (key, label) => `<button ${dis} id="set-${key}" class="toggle ${r.settings[key] ? 'on' : ''}" role="switch" aria-label="${label}" aria-checked="${r.settings[key]}" data-action="setting" data-key="${key}" data-value="${!r.settings[key]}"></button>`;

  const here = r.players.filter((p) => p.connected);
  const onClips = here.filter((p) => p.audio !== 'spotify' && p.audio !== 'deezer');
  const audioNote = !onClips.length
    ? (here.some((p) => p.audio === 'deezer')
      ? '🎧 Everyone plays full songs (Spotify or Deezer), in sync.'
      : '🎧 Everyone plays full songs through Spotify, so any song in the mix can come up.')
    : onClips.length === here.length
      ? 'Everyone hears 30-second clips, so only songs that have a clip are used.'
      : `${onClips.map((p) => p.name).join(', ')} will hear 30-second clips, so everyone hears the same clip, in sync. Only songs that have a clip are used.`;

  return `<section class="card glass blend-card">
    <div class="row"><h2 class="h3">The blend</h2><span class="spacer"></span><span class="small muted">${plural(parts.length, 'source')}</span></div>
    <p class="muted small" style="margin:6px 0 0">${contributors.length
      ? (() => {
          const n = parts.length;
          const each = Math.floor(r.settings.rounds / n);
          const split = r.settings.rounds % n ? `${each}–${each + 1}` : `${each}`;
          return `Same number of rounds for everyone: ${split} each out of ${r.settings.rounds}, mixed in random order${r.settings.preferShared ? ', with a couple of songs you have in common first' : ''}.`;
        })()
      : 'Nobody has added music yet, so the game will use the Top Charts. Tick some playlists or paste your songs to make it personal.'}</p>
    ${blendMosaic(r, contributors, useCharts)}
    <div class="blend-bar" aria-hidden="true">${parts.map((p) => `<span style="flex-grow:1;--c:${colorOf(p.id)};${phaseDelay(3000)}" title="${esc(p.name)}"></span>`).join('')}</div>
    <div class="blend-legend">${parts.map((p) => `<span><i style="background:${colorOf(p.id)}"></i>${esc(p.name)} <span class="muted">${p.id === 'charts' ? 'top 100' : `~${fmt(p.n)}`}</span></span>`).join('')}</div>
    <div class="settings">
      <div class="setting"><span>Rounds</span><span class="rounds-pick">${seg('rounds', 'Rounds', ROUND_OPTIONS)}${roundsBox(r, host)}</span></div>
      <div class="setting"><span>Time to answer</span>${seg('roundTime', 'Time to answer', TIME_OPTIONS, (o) => `${o}s`)}</div>
      <div class="setting"><span>Songs start</span>${seg('startAt', 'Where songs start', ['intro', 'middle', 'random'], (o) => ({ intro: 'From the start', middle: 'Mid-song', random: 'Random' })[o])}</div>
      <div class="setting"><span>A few songs in common first <span class="small muted">(max 20%)</span></span>${tog('preferShared', 'A few songs in common first')}</div>
      <div class="setting"><span>Mix in the Top Charts</span>${tog('charts', 'Mix in the Top Charts')}</div>
      <div class="setting"><span>Avoid songs already played <span class="small muted">(in this room)</span></span>${tog('noRepeats', 'Avoid songs already played in this room')}</div>
    </div>
    <p class="small muted" style="margin:16px 0 0">${esc(audioNote)}</p>
    ${startRow(r, host, hostName, here)}
  </section>`;
}

function viewLoading() {
  const l = S.room.loading || { message: 'Getting ready…', progress: 0 };
  return `<div class="topbar">${logo()}</div>
  <div class="center-stage"><div>
    <div class="tt-slot tt-big" data-turntable></div>
    <h1 style="font-size:1.8rem">Mixing your blend</h1>
    <p class="muted" style="margin:6px 0 0">${esc(l.message)}</p>
    <div class="progress"><span style="width:${Math.round((l.progress || 0) * 100)}%"></span></div>
  </div></div>`;
}

/** `gained`: show what everyone won this round (the whole reveal); `counting`: animate it (the reveal's first draw only). */
function ranking(players, { gained = false, counting = false, showAnswered = false } = {}) {
  const sorted = [...players].sort((a, b) => b.score - a.score);
  return `<ul class="ranking">${sorted.map((p, i) => `
    <li class="rank ${p.id === S.room.you ? 'me' : ''} ${i === 0 && p.score > 0 ? 'lead' : ''}" data-id="${esc(p.id)}" style="${p.connected ? '' : 'opacity:.45'}">
      <span class="pos">${i === 0 && p.score > 0 ? '👑' : i + 1}</span>${avatar(p, 'sm')}
      <span class="nm">${esc(p.name)}
        <span class="st">${showAnswered
          ? p.answered ? `<b class="ok">${p.answerRank === 1 ? '⚡ 1st' : `✓ ${ordinal(p.answerRank)}`}</b> · ${secs(p.answerMs)}` : 'listening…'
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

function viewGame(fresh) {
  const r = S.room;
  const g = r.game;
  if (g.phase === 'countdown') {
    return `<div class="topbar">${logo()}<span class="spacer"></span><span class="round-pill">Song ${g.index + 1} of ${g.total}</span></div>
    <div class="center-stage"><div>
      <h1 class="sr-only">Song ${g.index + 1} of ${g.total} is about to start</h1>
      ${g.index === 0 ? mixNotice(r) : ''}
      <div class="label">${g.index === 0 ? 'Get ready' : 'Next song in'}</div>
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

  let text;
  if (reveal) {
    const t = reveal.track;
    const owners = reveal.from.map((n) => {
      const p = r.players.find((x) => x.name === n);
      return `<span class="chip ${reveal.shared ? 'shared' : ''}"><i style="background:${p ? colorOf(p.id) : CHART_COLOR}"></i>${esc(n)}</span>`;
    }).join('');
    text = `<div class="label">${reveal.shared ? '🤝 In common between' : 'From the library of'}</div>
      <div class="from">${owners}</div>
      <h2 class="reveal-title">${esc(t.title)}</h2>
      <div class="muted">${esc(t.artists.join(', '))}${t.album ? ` · <span class="small">${esc(t.album)}</span>` : ''}</div>
      ${holdersLine(reveal.holders)}
      ${firstLine(r.players, reveal.results)}
      <div class="save-row">${saveButton(t, g.index)}</div>`;
  } else {
    // In the order they clicked: who buzzed first, and how fast (not what they picked).
    const answered = byAnswerOrder(r.players);
    text = `<div class="label">Song ${g.index + 1} of ${g.total}</div>
      <h2>${mine ? 'Locked in! See what the others picked…' : 'What’s playing?'}</h2>
      <ol class="answered-row" aria-label="Answered, in order">${answered.map((p) => `
        <li class="buzz ${p.answerRank === 1 ? 'first' : ''} ${isNew(`a${roundKey}`, p.id) ? 'pop' : ''}" title="${esc(p.name)}: ${ordinal(p.answerRank)} in ${secs(p.answerMs)}">
          <span class="rank-no">${p.answerRank === 1 ? '⚡' : ordinal(p.answerRank)}</span>${avatar(p, 'sm')}<span class="buzz-name">${esc(p.name)}</span><span class="buzz-time">${secs(p.answerMs)}</span>
        </li>`).join('')}
      </ol>
      ${answered.length ? `<div class="small muted" style="margin-top:6px">${answered.length}/${r.players.filter((p) => p.connected).length} answered</div>` : ''}`;
  }

  const pop = reveal
    ? myResult?.correct
      ? `<div class="points-pop good ${fresh ? 'rise' : ''}">+<span ${fresh ? `data-count-from="0" data-count-to="${myResult.points}"` : ''}>${fresh ? 0 : fmt(myResult.points)}</span>${myResult.sixSeven ? '<small class="six-seven-tag">6.7 s · ×1.5</small>' : ''}</div>`
      : `<div class="points-pop bad ${fresh ? 'rise' : ''}">${mine ? 'Not this time' : 'Too slow!'}</div>`
    : '';

  const choices = g.choices.map((c, i) => {
    let cls = '';
    if (reveal) cls = c.correct ? 'correct' : c.id === mine ? `wrong ${fresh ? 'shake' : ''}` : 'dim';
    else if (c.id === mine) cls = 'mine';
    if (fresh && !reveal) cls += ' enter';
    // Who picked this one: at the reveal, and live once you've answered yourself.
    const pickers = (c.pickedBy || []).map((id) => r.players.find((p) => p.id === id)).filter(Boolean);
    const state = reveal ? (c.correct ? ', correct answer' : c.id === mine ? ', your answer, wrong' : '') : c.id === mine ? ', your answer' : '';
    return `<button class="choice ${cls}" id="choice-${c.id}" style="--c:${PALETTE[i % PALETTE.length]};animation-delay:${i * 70}ms" data-action="answer" data-id="${c.id}" aria-pressed="${c.id === mine}"
      aria-label="${c.id.toUpperCase()}: ${esc(c.title)} by ${esc(c.artist)}${state}" aria-keyshortcuts="${i + 1}"
      ${reveal || mine ? 'aria-disabled="true"' : ''}>
      <span class="letter" aria-hidden="true">${c.id.toUpperCase()}</span>
      <span class="ct">${esc(c.title)}</span>
      <span class="ca">${esc(c.artist)}</span>
      ${c.pickedBy ? `<span class="pickers">${pickers.map((p) => `<span class="picker ${isNew(`pk${roundKey}`, `${c.id}:${p.id}`) ? 'pop' : ''}" title="${esc(p.name)}: ${ordinal(p.answerRank)}, ${secs(p.answerMs)}">${avatar(p, 'sm')}<small>${p.answerRank === 1 ? '⚡' : ''}${secs(p.answerMs)}</small></span>`).join('')}</span>` : ''}
    </button>`;
  }).join('');

  return `<div class="topbar">${logo()}<span class="spacer"></span><span class="small muted">Room ${esc(r.code)}</span></div>
  ${g.index === 0 ? mixNotice(r) : ''}
  <div class="game">
    <div>
      <div class="game-head">
        <h1 class="round-pill"><span class="sr-only">Song </span>${g.index + 1}<span aria-hidden="true">/</span><span class="sr-only"> of </span>${g.total}</h1>
        <div class="timer" data-timer-bar aria-hidden="true"><span style="width:${reveal ? 0 : 100}%"></span></div>
        <span class="timer-num" data-timer-num aria-hidden="true">${reveal ? '' : g.duration}</span>
      </div>
      <div class="card stage glass ${reveal ? 'is-reveal' : ''}">
        <div class="tt-slot tt-stage" data-turntable></div>
        <div class="stage-text">${text}</div>
        ${pop}
      </div>
      <div class="choices">${choices}</div>
    </div>
    <aside class="card glass">
      <h2 class="h3">Ranking</h2>
      ${ranking(r.players, { gained: !!reveal, counting: !!reveal && fresh, showAnswered: !reveal })}
      <label class="vol">🔈<input type="range" id="volume" min="0" max="1" step="0.05" value="${volume}" aria-label="Volume">🔊</label>
    </aside>
  </div>`;
}

/** The game's highlights, under the podium (3 of them, picked at random by the server). */
function bestOfView(list, fresh) {
  if (!list?.length) return '';
  const names = (who) => who.map((p) => `<b style="color:${colorOf(p.id)}">${esc(p.name)}</b>`).join(' & ');
  return `<section class="best-of">
    <h2 class="h3">Best of the game</h2>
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
  const sorted = [...r.players].sort((a, b) => b.score - a.score);
  const [p1, p2, p3] = sorted;
  const place = (p, n) => (p
    ? `<div class="place p${n} ${fresh ? 'rise' : ''}">
        ${n === 1 ? '<span class="crown" aria-hidden="true">👑</span>' : ''}${avatar(p)}
        <b>${esc(p.name)}</b><span class="muted small">${fmt(p.score)} pts</span>
        <div class="block" style="--pc:${colorOf(p.id)}">${n}</div></div>`
    : '<div></div>');
  const winnerIsMe = p1?.id === r.you;
  return `<div class="topbar">${logo()}<span class="spacer"></span><button class="btn btn-small btn-ghost" data-action="leave">Leave room</button></div>
  <div style="text-align:center;margin:8px 0 6px">
    <div class="label">Game over</div>
    <h1 class="final-title">${winnerIsMe ? 'You win! 🏆' : `${esc(p1?.name || '')} wins!`}</h1>
    <div class="start-row" style="justify-content:center;margin-top:12px">
      ${isHost() ? `<button class="btn btn-primary btn-big btn-glow" data-action="lobby">Play again</button>` : `<span class="muted">Waiting for the host to start another round…</span>`}
    </div>
  </div>
  <div class="podium">${place(p2, 2)}${place(p1, 1)}${place(p3, 3)}</div>
  ${bestOfView(r.final.bestOf, fresh)}
  ${mixNotice(r)}
  <div class="final-grid">
    <section class="card glass"><h2 class="h3">Final standings</h2>${ranking(r.players)}</section>
    <section class="card glass"><h2 class="h3">Tracklist</h2>
      <p class="muted small" style="margin:6px 0 0">Liked one? Open it in Spotify.</p>
      <ul class="track-grid">${r.final.tracks.map((t, i) => `
        <li style="animation-delay:${fresh ? i * 60 : 0}ms" class="${fresh ? 'enter' : ''}">
          <a target="_blank" rel="noopener" href="${t.spotifyId
            ? `https://open.spotify.com/track/${encodeURIComponent(t.spotifyId)}`
            : `https://open.spotify.com/search/${encodeURIComponent(`${t.title} ${t.artists[0]}`)}`}" aria-label="${esc(t.title)} by ${esc(t.artists.join(', '))}, open in Spotify">
            ${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy">` : '<span class="ph"></span>'}
            <span class="tn">${i + 1}</span>
            <span class="meta"><span class="t">${esc(t.title)}</span><span class="s">${esc(t.artists.join(', '))}</span><span class="s">from ${esc(t.from.join(' & '))}</span>
              ${t.holders?.length ? `<span class="s also" title="${esc(t.holders.map((h) => `${h.name}: ${h.where.join(', ')}`).join(' · '))}">also in ${esc(t.holders.map((h) => h.name).join(', '))}’s library</span>` : ''}</span>
          </a>
          ${S.me?.spotify ? `<span class="card-save">${saveButton(t, i, true)}</span>` : ''}
        </li>`).join('')}</ul>
    </section>
  </div>`;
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
  const scrollers = [...document.querySelectorAll('.source-list')].map((el) => el.scrollTop);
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
  $app.innerHTML = html;
  document.body.classList.toggle('at-home', !r);

  document.querySelectorAll('.source-list').forEach((el, i) => { el.scrollTop = scrollers[i] || 0; });
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus({ preventScroll: true });
      if (sel) try { el.setSelectionRange(...sel); } catch { /* not a text input */ }
    }
  }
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
    const top = [...r.players].sort((a, b) => b.score - a.score)[0];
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
    const top = [...st.players].sort((a, b) => b.score - a.score)[0];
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
    if (g.phase === 'question') announce('Listen. Pick the title with keys 1 to 4, or the buttons.');
    if (g.phase === 'reveal') {
      const res = g.reveal.results[st.you];
      const c = g.choices.find((x) => x.correct);
      const me = st.players.find((p) => p.id === st.you);
      const first = byAnswerOrder(st.players)[0];
      const firstText = first ? ` ${first.id === st.you ? 'You were' : `${first.name} was`} first to answer.` : '';
      announce(`${res?.correct ? `Correct, plus ${res.points} points${res.sixSeven ? ' (6.7 seconds: times 1.5)' : ''}.` : res ? 'Wrong.' : 'Time’s up.'} It was ${c.title} by ${c.artist}.${firstText} You have ${me?.score ?? 0} points.`);
    }
  }
  if (st.state === 'final' && prev?.state !== 'final') {
    const top = [...st.players].sort((a, b) => b.score - a.score)[0];
    announce(`Game over. ${top.id === st.you ? 'You win' : `${top.name} wins`} with ${top.score} points.`);
  }
  if (st.state === 'lobby' && prev?.state === 'lobby') {
    const before = new Set(prev.players.map((p) => p.id));
    const joined = st.players.filter((p) => !before.has(p.id)).map((p) => p.name);
    if (joined.length) announce(`${joined.join(', ')} joined.`);
  }
}

// ---------------------------------------------------------------- timer / countdown

function tick() {
  const g = S.room?.state === 'playing' ? S.room.game : null;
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
  const bar = document.querySelector('[data-timer-bar]');
  const num = document.querySelector('[data-timer-num]');
  if (bar && g.phase === 'question') {
    const total = g.duration * 1000;
    bar.firstElementChild.style.width = `${(left / total) * 100}%`;
    bar.classList.toggle('low', left < 4000);
    if (num) {
      num.textContent = Math.ceil(left / 1000);
      num.classList.toggle('low', left < 4000);
    }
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
// position the server picked so everyone hears the same part. Phones (the SDK is
// desktop-only), non-Premium accounts and guests fall back to the 30-second clip.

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

/** Browsers only let the Spotify player make sound after a click that came after it loaded. */
function activateSpotify() {
  if (SP.player && !SP.confirmed) SP.player.activateElement?.();
}

function initSpotifyPlayer() {
  const sp = S.me?.spotify;
  if (SP.player || SP.status !== 'off' || !sp?.streaming || sp.premium === false) return;
  if (IS_MOBILE) {
    spSetStatus('unsupported', 'Spotify’s web player doesn’t run on phones or tablets, so you’ll hear 30-second clips here.');
    return;
  }
  SP.status = 'loading';
  window.onSpotifyWebPlaybackSDKReady = () => {
    const player = new window.Spotify.Player({
      name: 'Earworm',
      getOAuthToken: (cb) => spToken().then(cb, () => spSetStatus('error', 'Your Spotify session expired, reconnect Spotify.')),
      volume,
    });
    player.addListener('ready', ({ device_id: id }) => { SP.deviceId = id; spSetStatus('ready'); });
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

const DZ = { ext: document.documentElement.dataset.earwormDeezer || null, status: 'off', error: null, ready: false, lag: 250 };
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

function dzSetStatus(status, error = null) {
  DZ.status = status;
  DZ.error = error;
  DZ.ready = status === 'ready';
  reportAudio();
  render();
}

const DZ_LOGIN = 'Log in to Deezer in the deezer.com tab (it only plays 30-second previews to visitors), then click “Try again”.';

async function connectDeezer() {
  store.set('deezer-full', true);
  dzSetStatus('connecting');
  const r = await ext('connect', {}, 45000);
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
  if (dzPreparedKey === key) return;
  dzPreparedKey = key;
  dzLoad = ext('load', { id: g.deezerId, positionMs: g.positionMs }, 12000).then((r) => {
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
  const g = S.room?.state === 'playing' ? S.room.game : null;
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
  const cur = S.room?.state === 'playing' ? S.room.game : null;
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
    const cur = S.room?.state === 'playing' ? S.room.game : null;
    if (cur && String(cur.index) === key && cur.phase !== 'reveal') playClip(cur, key);
  }, Math.max(0, g.deadline - now()));
}

/** Where the clip should be right now: the round's point plus the time since the start. */
function clipTarget(g) {
  return (g.clipOffsetMs || 0) / 1000 + Math.max(0, now() - roundStart(g)) / 1000;
}

function playClip(g, key) {
  if (!g.audio || playingKey === key) return;
  clearTimeout(clipTimer);
  if (preload.src === g.audio) [audio, preload] = [preload, audio];
  else load(audio, g.audio);
  preload.pause();
  playingKey = key;
  audio.volume = volume;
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
  const g = S.room?.state === 'playing' ? S.room.game : null;
  if (!g || g.phase === 'reveal' || playingKey !== String(g.index)) return;
  if (audio.paused || audio.seeking || audio.readyState < 3 || now() < roundStart(g)) return;
  const want = clipTarget(g);
  if (want < (audio.duration || 30) - 1 && Math.abs(audio.currentTime - want) > 0.15) {
    try { audio.currentTime = want; } catch { /* not seekable */ }
  }
}, 500);

// ---- routing: which source plays this round -----------------------------------------

function syncAudio() {
  const r = S.room;
  const g = r?.state === 'playing' ? r.game : null;
  if (!g) {
    audio.pause();
    if (spKey !== null) spPause();
    if (dzKey !== null || dzPreparedKey !== null) ext('stop');
    for (const t of [spTimer, spCheckTimer, clipTimer, checkTimer, dzTimer, dzCheckTimer]) clearTimeout(t);
    playingKey = null;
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
      prepareClip(g, key);
    }
  } else if (g.phase === 'question') {
    if (viaSpotify) startSpotify(g, key);
    else if (viaDeezer) dzPrepare(g, key); // joined during the round: load and start now
    else playClip(g, key);
  } else if (g.phase === 'reveal') {
    if (g.nextAudio) load(preload, g.nextAudio);
  }
}

$soundPrompt.addEventListener('click', () => {
  ensureAudioGraph();
  activateSpotify();
  unlockAudio();
  const g = S.room?.state === 'playing' ? S.room.game : null;
  if (playingKey !== null) {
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
  like(e, el) {
    e.preventDefault();
    const g = S.room?.game;
    const index = Number(el.dataset.index);
    const t = S.room?.state === 'final' ? S.room.final?.tracks?.[index] : g?.reveal?.track;
    if (!t) return;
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
  'deezer-toggle'(e, el) { e.preventDefault(); socket.emit('deezer:toggle', { id: el.dataset.id }); },
  'deezer-clear'() { socket.emit('deezer:clear'); },
  'deezer-full-on'() { connectDeezer(); },
  'deezer-full-off'() { disconnectDeezer(); },
  'skip-setup'() { S.skipSetup = true; render(); },
  'show-setup'() { S.skipSetup = false; render(); },
  'reload-library'() { loadLibrary(); },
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

function submitDeezer(text) {
  text = (text || '').trim();
  if (!text) return;
  S.deezerBusy = true;
  socket.emit('deezer:add', { text }, (res) => {
    S.deezerDraft = '';
    S.deezerBusy = false;
    if (res?.ok) {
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
  socket.emit('pasted:add', { text }, (res) => {
    S.pasteDraft = '';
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
  if (e.target.id === 'paste') {
    S.pasteDraft = e.target.value;
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(submitPaste, 400);
  }
  if (e.target.id === 'deezer-link') {
    S.deezerDraft = e.target.value;
    clearTimeout(pasteTimer);
    // a whole link pasted: add it right away; typing waits for Enter
    if (e.inputType === 'insertFromPaste') {
      pasteTimer = setTimeout(() => submitDeezer(S.deezerDraft), 400);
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

document.addEventListener('keydown', (e) => {
  // A key press also counts as permission to play sound.
  ensureAudioGraph();
  unlockAudio();
  activateSpotify();
  if (e.key === 'Enter' && e.target.id === 'set-rounds-custom') {
    submitRounds(e.target.value);
    return;
  }
  if (e.key === 'Enter' && e.target.id === 'deezer-link') {
    clearTimeout(pasteTimer);
    submitDeezer(e.target.value);
    return;
  }
  if (e.key === 'Enter' && (e.target.id === 'code' || e.target.id === 'name')) {
    const btn = document.querySelector('[data-action="join"]') && (e.target.id === 'code' || S.pendingCode)
      ? document.querySelector('[data-action="join"]')
      : document.querySelector('[data-action="create"]');
    btn?.click();
  }
  // 1-4 / A-D to answer
  const g = S.room?.game;
  if (g?.phase === 'question' && !g.myChoice && !/INPUT|TEXTAREA/.test(e.target.tagName)) {
    const idx = '1234'.indexOf(e.key) >= 0 ? '1234'.indexOf(e.key) : 'abcd'.indexOf(e.key.toLowerCase());
    const c = g.choices[idx];
    if (c) document.querySelector(`[data-action="answer"][data-id="${c.id}"]`)?.click();
  }
});

// ---------------------------------------------------------------- socket

socket.on('room:state', (st) => {
  // Rough clock until the round trips have measured it properly (see syncClock).
  if (!clock.synced) S.offset = st.serverNow - Date.now();
  const prev = S.room;
  S.room = st;
  announceChanges(prev, st);
  syncAudio();
  render();
  onTransition(prev, st);
});

// The server measures our network delay (to be fair with answer times): answer at once.
socket.on('net:ping', (ack) => { if (typeof ack === 'function') ack(); });

socket.on('connect', () => {
  syncClock();
  // After a dropped connection, rejoin the same room (the server keeps our seat and score).
  if (S.room) joinRoom(S.room.code, S.me.name);
});

socket.on('room:kicked', () => {
  S.room = null;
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
  // Only go if that page answers (no internet, GitHub down: just play without the detour).
  const reachable = await fetch(rem.page, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(2500) }).then(() => true, () => false);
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
  if (qs.get('spotify_error')) toast(qs.get('spotify_error'), 6000);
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
