// Spotify Web API: Authorization Code flow with PKCE (no client secret needed) + the few
// endpoints the game reads: profile, playlists, playlist items, liked songs.
import crypto from 'node:crypto';
import { sleep, shuffle, normalizeSpotifyTrack, cleanTitle, sameSong, sameArtist } from './util.js';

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

// Pages of 50 read per playlist (or Liked Songs) for a game: 100 random songs is plenty,
// since each player only gets their share of 5–20 rounds.
const SAMPLE_PAGES = 2;
const pageOffsets = (total, size = 50) => Array.from({ length: Math.max(1, Math.ceil(total / size)) }, (_, i) => i * size);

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
    }
    return this.auth.accessToken;
  }

  get(pathOrUrl) {
    return this.request('GET', pathOrUrl);
  }

  async request(method, pathOrUrl, attempt = 0) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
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
      const err = new Error('Spotify says too many requests right now');
      err.status = 429;
      throw err;
    }
    if (res.status === 401 && attempt < 1) {
      this.auth.expiresAt = 0; // force a refresh, then retry once
      return this.request(method, pathOrUrl, attempt + 1);
    }
    if (!res.ok) {
      const err = new Error(`Spotify ${res.status} on ${new URL(url).pathname}`);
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

  /** ♥ Save: put a song in the user's Liked Songs. */
  async saveTrack(id) {
    if (!/^[A-Za-z0-9]{22}$/.test(id)) throw Object.assign(new Error('not a Spotify song'), { status: 400 });
    try {
      await this.request('PUT', `/me/tracks?ids=${id}`);
    } catch (e) {
      // Spotify's 2026 API moved saved items to /me/library: try that if the old path is gone.
      if (![404, 410].includes(e.status)) throw e;
      await this.request('PUT', `/me/library?uris=${encodeURIComponent(`spotify:track:${id}`)}`);
    }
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

  /** A random sample of liked songs (`total` from the lobby avoids an extra request). */
  liked(total) {
    return this.sample('/me/tracks?limit=50', total);
  }

  /** A random sample of a playlist's songs. */
  async playlistTracks(id, total) {
    const pid = encodeURIComponent(id);
    try {
      return await this.sample(`/playlists/${pid}/items?limit=50`, total);
    } catch (e) {
      // Older API surface: /tracks. Fall back if /items is missing or refused.
      if ([400, 403, 404].includes(e.status)) return this.sample(`/playlists/${pid}/tracks?limit=50`, total);
      throw e;
    }
  }

  /**
   * A game only needs a few songs per player, so read a few random pages of 50 from anywhere
   * in the list (in parallel) instead of the whole list. Fewer requests: faster, and it keeps
   * the shared Spotify app under its request limit.
   */
  async sample(base, total, pages = SAMPLE_PAGES) {
    const out = [];
    const add = (page) => {
      for (const it of page.items || []) {
        const t = normalizeSpotifyTrack(it?.item ?? it?.track);
        if (t) out.push(t);
      }
    };
    let offsets;
    if (!total) {
      const first = await this.get(`${base}&offset=0`);
      add(first);
      total = first.total ?? 0;
      offsets = pageOffsets(total).filter((o) => o > 0);
      offsets = shuffle(offsets).slice(0, pages - 1);
    } else {
      offsets = shuffle(pageOffsets(total)).slice(0, pages);
    }
    const results = await Promise.allSettled(offsets.map((o) => this.get(`${base}&offset=${o}`)));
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
        const page = await this.get(`/tracks?ids=${valid.slice(i, i + 50).join(',')}`);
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
          const n = normalizeSpotifyTrack(await this.get(`/tracks/${id}`));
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

  /** Find a song on Spotify (used for Top Charts songs, which come from Deezer). */
  async searchTrack(track) {
    const artist = track.artists[0].replace(/"/g, '');
    const title = cleanTitle(track.title).replace(/"/g, '');
    const q = `track:"${title}" artist:"${artist}"`;
    const page = await this.get(`/search?type=track&limit=5&q=${encodeURIComponent(q)}`);
    const hit = (page.tracks?.items || []).find((t) => sameSong(t.name, track.title) && t.artists?.some((a) => sameArtist(a.name, artist)));
    return hit ? { spotifyId: hit.id, durationMs: hit.duration_ms || track.durationMs } : null;
  }

}

