// Songs from the player's own files (music videos, .m4a, .mp3…), done in the browser:
//  - title, artist, album and cover from the file's tags (MP4 / M4A and MP3), or from its name
//    ("Artist - Title (Official Video).mp4")
//  - a 30-second clip cut from the middle of the song: mono, 32 kHz, as WAV (~1.9 MB), evened
//    out in loudness, with short fades. Only that clip and a small cover are uploaded, never the
//    whole file (a music video can be hundreds of MB).
//  - no cover in the tags of a video: a frame of the video instead.

export const ACCEPT = '.mp4,.m4a,.m4v,.mov,.mp3,.aac,.wav,.ogg,.oga,.opus,.flac,.webm,audio/*,video/mp4,video/quicktime,video/webm';
const EXT = /\.(mp4|m4a|m4v|mov|mp3|aac|wav|ogg|oga|opus|flac|webm)$/i;
const VIDEO = /\.(mp4|m4v|mov|webm)$/i;
const RATE = 32000;
const CLIP_S = 30;
const FADE_S = 0.4;
const MIN_S = 20; // shorter than this: not a song
const MAX_FILE = 2 * 1024 ** 3; // the browser has to hold the whole file to decode it

export const isSongFile = (f) => EXT.test(f.name) || /^(audio|video)\//.test(f.type);

/** The folder a file was in ("Music/Anime/song.mp3" → "Anime"), when it came from "Choose a folder"; else ''. */
export const folderOf = (file) => clean(String(file.webkitRelativePath || '').split('/').slice(0, -1).pop());

/** Reads, cuts and uploads one file. Returns { clip, cover, title, artist, album, folder } or throws (with a reason for the player). */
export async function prepareSong(file, upload) {
  if (file.size > MAX_FILE) throw new Error('too big (over 2 GB)');
  const [tags, clip] = await Promise.all([readTags(file).catch(() => ({})), cutClip(file)]);
  const named = fromFileName(file.name);
  let title = clean(tags.title) || named.title;
  let artist = clean(tags.artist) || named.artist;
  // Tags with "Artist - Title" in the title and no artist (common in downloaded videos).
  if (!clean(tags.artist) && tags.title) {
    const split = fromFileName(tags.title + '.x');
    if (split.artist) ({ title, artist } = split);
  }
  title = tidyTitle(title);
  if (!title) throw new Error('no title found');
  const coverBlob = await makeCover(file, tags.cover).catch(() => null);
  const [clipId, coverId] = await Promise.all([upload(clip, 'audio/wav'), coverBlob ? upload(coverBlob, 'image/jpeg').catch(() => null) : null]);
  return { clip: clipId, cover: coverId, title, artist: artist || '', album: clean(tags.album) || '', folder: folderOf(file) };
}

// ---------------------------------------------------------------- names

const clean = (s) => String(s || '').replace(/\0/g, '').replace(/\s+/g, ' ').trim();

/** "(Official Video)", "[Lyrics]", "| Live at…" and the like: not part of the song's name. */
function tidyTitle(t) {
  const junk = /\s*[([](official|music|lyrics?|lyric|audio|video|visuali[sz]er|hd|hq|4k|clip officiel|clip|mv|m\/v|explicit|remaster(ed)?( \d{4})?)[^)\]]*[)\]]/gi;
  return clean(String(t || '').replace(junk, '').replace(/\s*\|.*$/, '').replace(/\s*[-–]\s*$/, ''));
}

/** "01. Artist - Title.mp4" → { artist, title }; "Title.mp3" → { title }. */
export function fromFileName(name) {
  const base = clean(name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^\d{1,3}\s*[.)\-–]\s*/, ''));
  const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { artist: clean(m[1]), title: tidyTitle(m[2]) } : { artist: '', title: tidyTitle(base) };
}

// ---------------------------------------------------------------- tags

async function bytes(file, start, length) {
  return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
}

export async function readTags(file) {
  const head = await bytes(file, 0, 12);
  const str = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (str(head, 0, 3) === 'ID3') return readId3(file);
  if (str(head, 4, 4) === 'ftyp') return readMp4(file);
  return {};
}

const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const name4 = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

/** MP4 / M4A: moov → udta → meta → ilst (©nam, ©ART, aART, ©alb, covr). */
async function readMp4(file) {
  // Find "moov" among the top-level boxes (it can be at the end of the file).
  let pos = 0;
  let moov = null;
  while (pos + 8 <= file.size) {
    const h = await bytes(file, pos, 16);
    let size = u32(h, 0);
    const type = name4(h, 4);
    if (size === 1) size = u32(h, 8) * 2 ** 32 + u32(h, 12);
    else if (size === 0) size = file.size - pos;
    if (size < 8) break;
    if (type === 'moov') {
      if (size > 64 * 1024 * 1024) return {};
      moov = await bytes(file, pos, size);
      break;
    }
    pos += size;
  }
  if (!moov) return {};
  const children = (b, start, end) => {
    const out = [];
    for (let i = start; i + 8 <= end; ) {
      const size = u32(b, i);
      if (size < 8 || i + size > end) break;
      out.push({ type: name4(b, i + 4), start: i, end: i + size });
      i += size;
    }
    return out;
  };
  const find = (list, type) => list.find((x) => x.type === type);
  const all = (list, type) => list.filter((x) => x.type === type);
  // There can be several udta / meta boxes (other apps' data): the tags are in the one with an ilst.
  let ilst = null;
  for (const udta of all(children(moov, 8, moov.length), 'udta')) {
    for (const meta of all(children(moov, udta.start + 8, udta.end), 'meta')) {
      ilst ||= find(children(moov, meta.start + 12, meta.end), 'ilst'); // meta has 4 bytes of version/flags
    }
  }
  if (!ilst) return {};
  const out = {};
  const utf8 = new TextDecoder();
  for (const item of children(moov, ilst.start + 8, ilst.end)) {
    const data = find(children(moov, item.start + 8, item.end), 'data');
    if (!data) continue;
    const payload = moov.subarray(data.start + 16, data.end);
    const kind = u32(moov, data.start + 8) & 0xffffff;
    const key = { '©nam': 'title', '©ART': 'artist', aART: 'albumArtist', '©alb': 'album' }[item.type];
    if (key) out[key] = utf8.decode(payload);
    else if (item.type === 'covr' && !out.cover) out.cover = new Blob([payload], { type: kind === 14 ? 'image/png' : 'image/jpeg' });
  }
  out.artist ||= out.albumArtist;
  return out;
}

/** MP3: ID3v2.2 / 2.3 / 2.4 (title, artist, album, picture). */
async function readId3(file) {
  const h = await bytes(file, 0, 10);
  const ver = h[3];
  const size = (h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9];
  const b = await bytes(file, 10, Math.min(size, 16 * 1024 * 1024));
  const out = {};
  const short = ver === 2;
  let i = 0;
  if (!short && h[5] & 0x40) i += ver === 4 ? (b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3] : u32(b, 0) + 4; // extended header
  const text = (frame) => {
    const enc = frame[0];
    const body = frame.subarray(1);
    const d = enc === 0 ? new TextDecoder('latin1') : enc === 3 ? new TextDecoder('utf-8') : new TextDecoder(enc === 2 ? 'utf-16be' : 'utf-16');
    return d.decode(body).split('\0')[0];
  };
  while (i + (short ? 6 : 10) <= b.length) {
    const id = String.fromCharCode(...b.subarray(i, i + (short ? 3 : 4)));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const fsize = short ? (b[i + 3] << 16) | (b[i + 4] << 8) | b[i + 5] : ver === 4 ? (b[i + 4] << 21) | (b[i + 5] << 14) | (b[i + 6] << 7) | b[i + 7] : u32(b, i + 4);
    const start = i + (short ? 6 : 10);
    const frame = b.subarray(start, start + fsize);
    const key = { TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist', TPE2: 'albumArtist', TP2: 'albumArtist', TALB: 'album', TAL: 'album' }[id];
    if (key && frame.length) out[key] = text(frame);
    else if ((id === 'APIC' || id === 'PIC') && !out.cover && frame.length > 4) {
      const enc = frame[0];
      let j = 1;
      let mime = 'image/jpeg';
      if (short) j += 3; // image format, 3 letters
      else {
        const z = frame.indexOf(0, j);
        mime = String.fromCharCode(...frame.subarray(j, z)) || mime;
        j = z + 1;
      }
      j += 1; // picture type
      // description, ended by one zero (latin1/utf-8) or two (utf-16)
      if (enc === 1 || enc === 2) {
        while (j + 1 < frame.length && (frame[j] || frame[j + 1])) j += 2;
        j += 2;
      } else {
        while (j < frame.length && frame[j]) j++;
        j += 1;
      }
      out.cover = new Blob([frame.subarray(j)], { type: mime.includes('/') ? mime : `image/${mime.toLowerCase()}` });
    }
    i = start + fsize;
  }
  out.artist ||= out.albumArtist;
  return out;
}

// ---------------------------------------------------------------- the clip

/** A 30-second WAV from around a third of the way into the song. */
export async function cutClip(file) {
  let audio;
  try {
    audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('this browser can’t read its sound');
  }
  if (audio.duration < MIN_S) throw new Error(`too short (${Math.round(audio.duration)} s)`);
  const n = Math.min(Math.round(CLIP_S * RATE), audio.length);
  const from = Math.max(0, Math.min(Math.round(audio.length * 0.33), audio.length - n));
  // Mono: the average of the channels.
  const mono = new Float32Array(n);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let k = 0; k < n; k++) mono[k] += ch[from + k] / audio.numberOfChannels;
  }
  // About as loud as the Deezer clips, without clipping.
  let peak = 0;
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const v = Math.abs(mono[k]);
    if (v > peak) peak = v;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / n);
  const gain = peak ? Math.min(0.97 / peak, rms ? 0.16 / rms : 1) : 1;
  const fade = Math.round(FADE_S * RATE);
  const pcm = new DataView(new ArrayBuffer(44 + n * 2));
  const w = (o, s) => [...s].forEach((ch, k) => pcm.setUint8(o + k, ch.charCodeAt(0)));
  w(0, 'RIFF'); pcm.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); pcm.setUint32(16, 16, true); pcm.setUint16(20, 1, true); pcm.setUint16(22, 1, true);
  pcm.setUint32(24, RATE, true); pcm.setUint32(28, RATE * 2, true); pcm.setUint16(32, 2, true); pcm.setUint16(34, 16, true);
  w(36, 'data'); pcm.setUint32(40, n * 2, true);
  for (let k = 0; k < n; k++) {
    const env = Math.min(1, k / fade, (n - 1 - k) / fade);
    const v = Math.max(-1, Math.min(1, mono[k] * gain * env));
    pcm.setInt16(44 + k * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([pcm.buffer], { type: 'audio/wav' });
}

// ---------------------------------------------------------------- the cover

/** A 300 px square JPEG: the tags' picture, or for a video, a frame from a third of the way in. */
export async function makeCover(file, tagCover) {
  let source = null;
  if (tagCover?.size) source = await createImageBitmap(tagCover).catch(() => null);
  if (!source && (VIDEO.test(file.name) || file.type.startsWith('video/'))) source = await videoFrame(file);
  if (!source) return null;
  const size = 300;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const sw = source.width || source.videoWidth;
  const sh = source.height || source.videoHeight;
  const side = Math.min(sw, sh);
  canvas.getContext('2d').drawImage(source, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, size, size);
  source.close?.();
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85));
}

function videoFrame(file) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = (result) => {
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => done(null), 8000);
    v.muted = true;
    v.preload = 'auto';
    v.onerror = () => done(null);
    v.onloadedmetadata = () => {
      if (!v.videoWidth) return done(null); // sound only
      v.currentTime = Math.min(v.duration * 0.33, Math.max(0, v.duration - 1));
    };
    v.onseeked = async () => {
      // A bitmap now: the video element goes away when we're done.
      done(await createImageBitmap(v).catch(() => null));
    };
    v.src = url;
  });
}
