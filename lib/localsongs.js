// Songs from players' own files (.mp4, .m4a, .mp3…). The player's browser reads the file, cuts a
// 30-second clip out of it (WAV) and a small cover (JPEG), and uploads only those: never the whole
// file. They're kept on the host's computer, named by a hash of their content (the same clip
// uploaded twice is stored once), and served to everyone in the game from /media/<id>.<ext>.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CLIP_MAX_BYTES = 4 * 1024 * 1024; // a 30 s mono WAV at 32 kHz is ~1.9 MB
export const COVER_MAX_BYTES = 400 * 1024;
export const LOCAL_MAX = 500; // local songs kept per player
const UNUSED_DAYS = 90; // a clip no remembered player has is deleted when it's older than this
const ID_RE = /^[a-f0-9]{32}$/;

const KINDS = {
  wav: { type: 'audio/wav', max: CLIP_MAX_BYTES, ok: (b) => b.length > 44 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE' },
  jpg: { type: 'image/jpeg', max: COVER_MAX_BYTES, ok: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
};

export const kindOf = (contentType) => Object.keys(KINDS).find((k) => KINDS[k].type === String(contentType || '').split(';')[0].trim()) || null;
export const isMediaId = (id) => typeof id === 'string' && ID_RE.test(id);

export function createLocalStore(dir) {
  const file = (id, ext) => path.join(dir, `${id}.${ext}`);
  return {
    dir,
    /** Keep an uploaded clip or cover. Returns its id, or throws with a message for the player. */
    save(buf, kind) {
      const k = KINDS[kind];
      if (!k) throw new Error('Only WAV clips and JPEG covers can be uploaded.');
      if (!Buffer.isBuffer(buf) || !k.ok(buf)) throw new Error(`That isn’t a ${kind === 'wav' ? 'WAV clip' : 'JPEG image'}.`);
      if (buf.length > k.max) throw new Error('That file is too big.');
      const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
      fs.mkdirSync(dir, { recursive: true });
      const target = file(id, kind);
      if (!fs.existsSync(target)) {
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, target);
      } else {
        fs.utimesSync(target, new Date(), new Date()); // uploaded again: not an old one (see cleanUp)
      }
      return id;
    },
    /** Delete the old clips and covers that aren't in `used` (a Set of ids). → how many. */
    cleanUp(used) {
      const cutoff = Date.now() - UNUSED_DAYS * 86_400_000;
      let n = 0;
      for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        const [id, ext] = name.split('.');
        if (!ID_RE.test(id) || !KINDS[ext] || used.has(id)) continue;
        try {
          if (fs.statSync(path.join(dir, name)).mtimeMs >= cutoff) continue;
          fs.unlinkSync(path.join(dir, name));
          n++;
        } catch { /* in use, or already gone: next time */ }
      }
      return n;
    },
    has: (id, kind) => isMediaId(id) && !!KINDS[kind] && fs.existsSync(file(id, kind)),
    pathOf: (id, kind) => (isMediaId(id) && KINDS[kind] ? file(id, kind) : null),
    typeOf: (kind) => KINDS[kind]?.type || null,
  };
}

const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * One local song as sent by a browser → the stored shape ({ clip, cover, title, artist, album, folder }),
 * or null if it's not usable. The clip (and cover, if any) must already be uploaded.
 */
export function cleanLocalSong(x, store) {
  if (!x || typeof x !== 'object') return null;
  const title = text(x.title, 200);
  const artist = text(x.artist, 200) || 'Unknown artist';
  if (!title || !store.has(x.clip, 'wav')) return null;
  return { clip: x.clip, cover: store.has(x.cover, 'jpg') ? x.cover : null, title, artist, album: text(x.album, 200) || null, folder: text(x.folder, 120) || null };
}
