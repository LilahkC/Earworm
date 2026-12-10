// Spotify Web API: Authorization Code flow with PKCE (no client secret needed) + the few
// endpoints the game reads: profile, playlists, playlist items, liked songs.
import crypto from 'node:crypto';
import { sleep, shuffle, normalizeSpotifyTrack, cleanTitle, sameSong, sameArtist, BLOCK, spreadOffsets, blockPages } from './util.js';

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';

export const SCOPES = [
  'user-read-private',
  'user-read-email', // required by the Web Playback SDK
  'streaming', // Web Playback SDK: play full songs in the browser (Premium)
  'user-modify-playback-state', // start a track at a position on that browser player
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
  'user-library-modify', // ♥ Save: add a song from the game to your Liked Songs
].join(' ');

export const hasStreaming = (auth) => !!auth?.scope?.split(' ').includes('streaming');

export function createPkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function authorizeUrl({ clientId, redirectUri, state, challenge }) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    state,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    show_dialog: 'true', // always show Spotify's screen: everyone logs in each time, nothing is silently reused
  });
  return `${ACCOUNTS}/authorize?${params}`;
}

async function tokenRequest(params) {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Spotify token error: ${body.error_description || body.error || res.status}`);
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    scope: body.scope || '',
    expiresAt: Date.now() + (Number(body.expires_in || 3600) - 60) * 1000,
  };
}

export const exchangeCode = ({ clientId, redirectUri, code, verifier }) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });

const refreshTokens = ({ clientId, refreshToken }) =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });

/**
 * When Spotify pauses the app ("too many requests, wait N seconds"), shared by every player:
 * all players use the same Spotify app, so its request allowance is shared too.
 */
export const spotifyPause = { until: 0 };
export function formatWait(ms) {
  const m = Math.ceil(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}

// Blocks of 50 songs read per playlist (or Liked Songs) for a game. Lists are in the order songs
// were added, so a block is a slice of time (often a whole album): blocks are spread over the
// whole list so a game mixes every period, not just one or two.
const SAMPLE_BLOCKS = 4;
export { spreadOffsets }; // used to be defined here
const pageOffsets = (total, size = BLOCK) => Array.from({ length: Math.max(1, Math.ceil(total / size)) }, (_, i) => i * size);

/** Called with a login's tokens whenever Spotify refreshes them (the server keeps remembered logins up to date). */
export const tokenHooks = { onRefresh: null };

export class SpotifyClient {
  /** `auth` is the session's token object; refreshed tokens are written back into it. */
  constructor(auth, clientId) {
    this.auth = auth;
    this.clientId = clientId;
  }

  async token() {
    if (Date.now() >= this.auth.expiresAt) {
      const t = await refreshTokens({ clientId: this.clientId, refreshToken: this.auth.refreshToken });
      this.auth.accessToken = t.accessToken;
      this.auth.expiresAt = t.expiresAt;
      if (t.refreshToken) this.auth.refreshToken = t.refreshToken;
      if (t.scope) this.auth.scope = t.scope;
      tokenHooks.onRefresh?.(this.auth);
    }
    return this.auth.accessToken;
  }

  get(pathOrUrl) {
    return this.request('GET', pathOrUrl);
  }

  async request(method, pathOrUrl, attempt = 0) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
    // Spotify paused the app ("wait N seconds"): don't call it at all until then. Every call
    // during a pause is refused anyway, and can make the pause longer.
    if (Date.now() < spotifyPause.until) {
      const err = new Error(`Spotify has paused this app for ${formatWait(spotifyPause.until - Date.now())} (too many requests)`);
      err.status = 429;
      err.retryAfter = Math.ceil((spotifyPause.until - Date.now()) / 1000);
      throw err;
    }
    const res = await fetch(url, {
      method,
      // English names where Spotify has them (e.g. Japanese artists)
      headers: { Authorization: `Bearer ${await this.token()}`, 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 429) {
      // All players share one Spotify app, so its request budget runs out fast. Wait once if
      // Spotify asks for a short pause; otherwise give up on this request instead of stalling the game.
      const wait = Number(res.headers.get('retry-after') || 1);
      if (attempt < 1 && wait <= 3) {
        await sleep(wait * 1000);
        return this.request(method, pathOrUrl, attempt + 1);
      }
      // A real pause: remember it for everyone (all players share the one Spotify app).
      if (wait > 3) spotifyPause.until = Math.max(spotifyPause.until, Date.now() + wait * 1000);
      const err = new Error(wait > 60 ? `Spotify has paused this app for ${formatWait(wait * 1000)} (too many requests)` : 'Spotify says too many requests right now');
      err.status = 429;
      err.retryAfter = wait; // seconds Spotify asks us to wait
      throw err;
    }
    if (res.status === 401 && attempt < 1) {
      this.auth.expiresAt = 0; // force a refresh, then retry once
      return this.request(method, pathOrUrl, attempt + 1);
    }
    if (!res.ok) {
      // Spotify explains refusals in the body ({ error: { message } }): keep that for the player.
      let why = '';
      try {
        why = JSON.parse(await res.text())?.error?.message || '';
      } catch { /* no JSON body */ }
      const err = new Error(`Spotify ${res.status} on ${new URL(url).pathname}${why ? `: ${why}` : ''}`);
      err.status = res.status;
      throw err;
    }
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  /**
   * The whole library, one page at a time (for "who has this song"): Liked Songs, then every
   * playlist the user has, selected for the game or not. Yields { source, tracks } per request,
   * so the caller sets the pace. Stops after `cap` songs.
   */
  async *libraryPages(cap = 3000) {
    let count = 0;
    let url = '/me/tracks?limit=50';
    while (url && count < cap) {
      const page = await this.get(url);
      const tracks = (page.items || []).map((it) => normalizeSpotifyTrack(it?.item ?? it?.track)).filter(Boolean);
      count += tracks.length;
      yield { source: 'Liked Songs', tracks };
      url = page.next;
    }
    const lists = await this.playlists(100);
    for (const pl of lists) {
      if (count >= cap) break;
      const pid = encodeURIComponent(pl.id);
      let next = `/playlists/${pid}/items?limit=50`;
      let first = true;
      while (next && count < cap) {
        let page;
        try {
          page = await this.get(next);
        } catch (e) {
          if (e.status === 429 || e.status === 401) throw e;
          if (first && [400, 403, 404].includes(e.status) && next.includes('/items?')) {
            next = `/playlists/${pid}/tracks?limit=50`; // older API surface
            continue;
          }
          break; // this playlist can't be read: skip it
        }
        first = false;
        const tracks = (page.items || []).map((it) => normalizeSpotifyTrack(it?.item ?? it?.track)).filter(Boolean);
        count += tracks.length;
        yield { source: pl.name, tracks };
        next = page.next;
      }
    }
  }

  /**
   * ♥ Save: put a song in the user's Liked Songs.
   * Spotify's February 2026 changes removed PUT /me/tracks for development-mode apps (it answers
   * 403) and replaced it with PUT /me/library, which takes spotify: URIs in the query string.
   * Older apps that don't have the new endpoint still use the old one.
   */
  async saveTrack(id) {
    if (!/^[A-Za-z0-9]{22}$/.test(id)) throw Object.assign(new Error('not a Spotify song'), { status: 400 });
    try {
      await this.request('PUT', `/me/library?uris=${encodeURIComponent(`spotify:track:${id}`)}`);
    } catch (e) {
      if (![404, 405, 410].includes(e.status)) throw e;
      await this.request('PUT', `/me/tracks?ids=${id}`);
    }
  }

  /** Take a song out of the user's Liked Songs (same endpoints as saving, with DELETE). */
  async unsaveTrack(id) {
    if (!/^[A-Za-z0-9]{22}$/.test(id)) throw Object.assign(new Error('not a Spotify song'), { status: 400 });
    try {
      await this.request('DELETE', `/me/library?uris=${encodeURIComponent(`spotify:track:${id}`)}`);
    } catch (e) {
      if (![404, 405, 410].includes(e.status)) throw e;
      await this.request('DELETE', `/me/tracks?ids=${id}`);
    }
  }

  /**
   * Which of these songs are in the user's Liked Songs: one request per 40 songs.
   * February 2026 API: GET /me/library/contains?uris=…; older apps: GET /me/tracks/contains?ids=….
   * Returns a Set of the Spotify ids that are liked.
   */
  async likedAmong(ids) {
    const all = [...new Set(ids.filter((id) => /^[A-Za-z0-9]{22}$/.test(id)))];
    const out = new Set();
    for (let i = 0; i < all.length; i += 40) for (const id of await this.likedAmong40(all.slice(i, i + 40))) out.add(id);
    return out;
  }

  async likedAmong40(valid) {
    if (!valid.length) return new Set();
    let flags;
    try {
      flags = await this.get(`/me/library/contains?uris=${encodeURIComponent(valid.map((id) => `spotify:track:${id}`).join(','))}`);
    } catch (e) {
      if (![404, 405, 410].includes(e.status)) throw e;
      flags = await this.get(`/me/tracks/contains?ids=${valid.join(',')}`);
    }
    const list = Array.isArray(flags) ? flags : flags?.items || [];
    return new Set(valid.filter((id, i) => list[i] === true));
  }

  /** Whether the login includes a permission (e.g. 'user-library-modify'). Unknown → true. */
  hasScope(scope) {
    return !this.auth?.scope || this.auth.scope.split(' ').includes(scope);
  }

  me() {
    return this.get('/me');
  }

  async playlists(max = 300) {
    const out = [];
    let url = '/me/playlists?limit=50';
    while (url && out.length < max) {
      const page = await this.get(url);
      for (const p of page.items || []) {
        if (!p?.id) continue;
        out.push({
          id: p.id,
          name: p.name || 'Untitled playlist',
          image: p.images?.[0]?.url || null,
          // Spotify renamed playlist.tracks -> playlist.items in 2026; accept both.
          total: p.items?.total ?? p.tracks?.total ?? null,
          owner: p.owner?.display_name || '',
        });
      }
      url = page.next;
    }
    return out;
  }

  async likedTotal() {
    const page = await this.get('/me/tracks?limit=1');
    return page.total ?? 0;
  }

  /**
   * One page of a list, in the list's order, to look through it in the lobby (and leave songs
   * out): 'liked' or a playlist id. Returns { songs, next (offset, or null at the end), total }.
   */
  async listPage(id, offset = 0) {
    const o = Math.max(0, Math.floor(Number(offset)) || 0);
    const get = (base) => this.get(`${base}?limit=50&offset=${o}&market=from_token`);
    let page;
    if (id === 'liked') page = await get('/me/tracks');
    else {
      const pid = encodeURIComponent(id);
      try {
        page = await get(`/playlists/${pid}/items`);
      } catch (e) {
        if (![400, 403, 404].includes(e.status)) throw e;
        page = await get(`/playlists/${pid}/tracks`);
      }
    }
    const items = page.items || [];
    const songs = items.map((it) => normalizeSpotifyTrack(it?.item ?? it?.track)).filter(Boolean);
    const total = page.total ?? songs.length;
    return { songs, next: items.length && o + items.length < total ? o + items.length : null, total };
  }

  /** A random sample of liked songs (`total` from the lobby avoids an extra request). */
  liked(total) {
    return this.sample('/me/tracks?limit=50&market=from_token', total);
  }

  /** A random sample of a playlist's songs. */
  async playlistTracks(id, total) {
    const pid = encodeURIComponent(id);
    try {
      return await this.sample(`/playlists/${pid}/items?limit=50&market=from_token`, total);
    } catch (e) {
      // Older API surface: /tracks. Fall back if /items is missing or refused.
      if ([400, 403, 404].includes(e.status)) return this.sample(`/playlists/${pid}/tracks?limit=50&market=from_token`, total);
      throw e;
    }
  }

  /**
   * A game only needs a few songs per player, so read a few blocks of 50 (in parallel), one from
   * each part of the list, instead of the whole list. Few requests: fast, and it keeps the shared
   * Spotify app under its request limit. Small lists are read whole.
   */
  async sample(base, total, blocks = SAMPLE_BLOCKS) {
    const out = [];
    const seen = new Set();
    const add = (page) => {
      for (const it of page.items || []) {
        const t = normalizeSpotifyTrack(it?.item ?? it?.track);
        if (t && !seen.has(t.spotifyId || t.key)) {
          seen.add(t.spotifyId || t.key);
          out.push(t);
        }
      }
    };
    let first = null;
    if (!total) {
      first = await this.get(`${base}&offset=0`); // tells the size
      total = first.total ?? 0;
    }
    let pages;
    if (total <= BLOCK * blocks) {
      pages = pageOffsets(total).map((o) => [o, BLOCK]); // small list: all of it
      if (first) {
        add(first);
        pages = pages.filter(([o]) => o > 0);
      }
    } else {
      // The page read for the size isn't kept: it would put the newest songs in every game.
      pages = spreadOffsets(total, blocks).flatMap((o) => blockPages(o, total));
    }
    const url = (o, n) => `${base.replace(/limit=\d+/,`limit=${n}`)}&offset=${o}`;
    const results = await Promise.allSettled(pages.map(([o, n]) => this.get(url(o, n))));
    for (const r of results) if (r.status === 'fulfilled') add(r.value);
    if (!out.length && results.length) throw results.find((r) => r.status === 'rejected')?.reason || new Error('empty');
    return out;
  }

  /** Title, artist and cover for track ids (songs pasted by players who aren't logged in). */
  async tracksByIds(ids) {
    const valid = ids.filter((id) => /^[A-Za-z0-9]{22}$/.test(id));
    try {
      const out = [];
      for (let i = 0; i < valid.length; i += 50) {
        const page = await this.get(`/tracks?ids=${valid.slice(i, i + 50).join(',')}&market=from_token`);
        for (const t of page.tracks || []) {
          const n = normalizeSpotifyTrack(t);
          if (n) out.push(n);
        }
      }
      return out;
    } catch (e) {
      if (![400, 403, 404].includes(e.status)) throw e;
    }
    // The batch endpoint isn't available to every app (Development Mode, 2026): one by one.
    const out = [];
    let next = 0;
    let failures = 0;
    const worker = async () => {
      while (next < valid.length) {
        const id = valid[next++];
        try {
          const n = normalizeSpotifyTrack(await this.get(`/tracks/${id}?market=from_token`));
          if (n) out.push(n);
          failures = 0;
        } catch (e) {
          if (e.status === 401 || e.status === 429) throw e;
          // Refused again and again: this endpoint isn't open to the app, stop asking.
          if (++failures >= 3 && !out.length) throw e;
        }
      }
    };
    await Promise.all([worker(), worker()]);
    return out;
  }

  /** Find a song on Spotify that can be played here (Top Charts and Deezer songs, greyed-out Spotify ones). */
  async searchTrack(track) {
    const artist = track.artists[0].replace(/"/g, '');
    const title = cleanTitle(track.title).replace(/"/g, '');
    const q = `track:"${title}" artist:"${artist}"`;
    const page = await this.get(`/search?type=track&limit=5&market=from_token&q=${encodeURIComponent(q)}`);
    const hit = (page.tracks?.items || []).find((t) => t.is_playable !== false && !t.restrictions?.reason && sameSong(t.name, track.title) && t.artists?.some((a) => sameArtist(a.name, artist)));
    return hit ? { spotifyId: hit.id, durationMs: hit.duration_ms || track.durationMs } : null;
  }

}

