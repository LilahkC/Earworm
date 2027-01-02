// Remembered players: log in once (Spotify) or add your Deezer profile once, then just open the
// host's link. Kept per player: their Spotify login, their name, their Deezer profile and picks.
//
// The game's address changes at every launch (a new tunnel link), so the browser can't keep a
// login cookie for it. What stays the same is the login relay on GitHub Pages
// (docs/callback, docs/remember). That page keeps one random secret per browser and gives each
// host a key derived from it: HMAC(secret, host id). This host keeps what it remembers about the
// person under a hash of that key, in this computer's data folder.
//
// The host id is this host's public key. The host signs every game address it sends people to
// the relay with, and the relay checks that signature before handing out a key, so another
// Earworm game (or anyone) can't get a key meant for this host delivered to themselves.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEEP_DAYS = 90; // a login nobody used for this long is forgotten
const KEY_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url

// What can be kept about a person besides their Spotify login (see set()).
const FIELDS = ['name', 'deezer', 'spotLists', 'local', 'excluded', 'kept', 'translate', 'usedLists'];

const pickAuth = (a) => ({ accessToken: a.accessToken, refreshToken: a.refreshToken, scope: a.scope || '', expiresAt: a.expiresAt || 0 });
const hashOf = (key) => crypto.createHash('sha256').update(key).digest('hex');
const sameName = (name) => String(name || '').trim().toLowerCase();
const isKey = (key) => typeof key === 'string' && KEY_RE.test(key);

/** The text the host signs for a game address (checked by the relay pages). */
export const originMessage = (origin) => `earworm-origin:${origin}`;

export function createRememberStore(file) {
  let data = {};
  let readable = false;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    readable = !!data.people;
  } catch {
    /* first run */
  }
  let dirty = false;
  if (!data.privateKey) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    data.privateKey = privateKey.export({ type: 'pkcs8', format: 'pem' });
    data.publicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    dirty = true;
  }
  data.people ||= {};
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const [h, p] of Object.entries(data.people)) {
    if (!(p.lastUsed > cutoff)) {
      delete data.people[h];
      dirty = true;
    }
  }
  const privateKey = crypto.createPrivateKey(data.privateKey);

  const write = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  };
  let timer = null;
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        write();
      } catch (e) {
        console.error(`[remember] couldn’t save remembered logins: ${e.message}`);
      }
    }, 300);
    timer.unref?.();
  };
  if (dirty) save();

  const empty = (rec) => !rec.auth && !rec.deezer && !rec.spotLists?.length && !rec.name && !rec.local?.length && !rec.excluded?.length && !rec.kept?.length && rec.translate == null;

  return {
    /** This host's id (its public key), sent to the relay pages. */
    hostId: data.publicKey,
    /** Signature of a game address, for the relay pages to check. */
    signOrigin: (origin) => crypto.sign('sha256', Buffer.from(originMessage(origin)), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    validKey: isKey,
    /** The record id for a key (the key itself is never stored). */
    idOf: (key) => (isKey(key) ? hashOf(key) : null),

    /** Keep this person's login under their key. Returns the record's id (the key's hash). */
    remember(key, auth, profile) {
      if (!isKey(key)) return null;
      const id = hashOf(key);
      data.people[id] = { ...data.people[id], auth: pickAuth(auth), profile, lastUsed: Date.now() };
      save();
      return id;
    },
    /** What's kept under this key ({ id, auth?, profile?, name?, deezer?, spotLists?, local?, excluded?, kept?, translate?, usedLists? }), or null. */
    find(key) {
      if (!isKey(key)) return null;
      const id = hashOf(key);
      const rec = data.people[id];
      if (!rec) return null;
      return { id, auth: rec.auth ? { ...rec.auth } : null, profile: rec.profile || null, name: rec.name || null, deezer: rec.deezer || null, spotLists: rec.spotLists || null, local: rec.local || null, excluded: rec.excluded || null, kept: rec.kept || null, translate: rec.translate ?? null, usedLists: rec.usedLists || null };
    },
    /** Keep (or with null, drop) one thing about a person: 'name', 'deezer', 'spotLists' (Spotify playlists added by link), 'local' (their own files' songs), 'excluded' (songs they left out), 'kept' (songs they let come back) 'translate' (Japanese names switch) or 'usedLists' (lists they already played with). */
    set(id, field, value) {
      if (!id || !FIELDS.includes(field)) return;
      const rec = (data.people[id] ||= {});
      if (value == null) delete rec[field];
      else rec[field] = value;
      rec.lastUsed = Date.now();
      if (empty(rec)) delete data.people[id];
      save();
    },
    /** Was there a file, and could it be read? */
    readable,
    /** Every clip and cover of the remembered players' songs from files. */
    mediaInUse: () => new Set(Object.values(data.people).flatMap((p) => (p.local || []).flatMap((x) => [x.clip, x.cover])).filter(Boolean)),
    /**
     * The songs from files kept under a player's name, on any of their browsers but `exceptId` (the
     * one they have now): { songs, lastUsed }, the last used first. A name isn't a proof of who it
     * is: only for what may be shared between friends (30-second clips), never for logins.
     */
    uploadsOf(name, exceptId = null) {
      const wanted = sameName(name);
      if (!wanted) return { songs: [], lastUsed: null };
      const found = Object.entries(data.people)
        .filter(([id, p]) => id !== exceptId && p.local?.length && sameName(p.name || p.profile?.name) === wanted)
        .map(([, p]) => p)
        .sort((x, y) => y.lastUsed - x.lastUsed);
      return { songs: found.flatMap((p) => p.local), lastUsed: found[0]?.lastUsed || null };
    },
    hasSpotify: (id) => !!(id && data.people[id]?.auth),
    /** "Log out" of Spotify: forget the login, keep the rest (name, Deezer). */
    forgetSpotify(id) {
      const rec = id && data.people[id];
      if (!rec?.auth) return;
      delete rec.auth;
      delete rec.profile;
      if (empty(rec)) delete data.people[id];
      save();
    },
    /** Spotify gave new tokens (they're refreshed every hour): keep the new ones. */
    update(id, auth, profile) {
      const rec = data.people[id];
      if (!rec?.auth) return;
      rec.auth = pickAuth(auth);
      if (profile) rec.profile = profile;
      rec.lastUsed = Date.now();
      save();
    },
    forget(id) {
      if (id && data.people[id]) {
        delete data.people[id];
        save();
      }
    },
    /** Write now (tests, shutdown). */
    flush() {
      clearTimeout(timer);
      write();
    },
  };
}
