// The game's own pages (HTML, CSS, scripts), sent compressed: they leave from the host's home
// connection, where the upload is slow, and shrink to about a quarter.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const ENCODERS = {
  br: (buf) => promisify(zlib.brotliCompress)(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }),
  gzip: promisify(zlib.gzip),
};
const TEXT_FILE = /^\/(?:[\w-]+\/)*[\w.-]+\.(?:html|css|js)$/;

/** Express middleware: the text files of `dir`, compressed. Anything else goes on to the next one. */
export function compressedStatic(dir) {
  const ready = new Map(); // "encoding path" -> { mtimeMs, etag, body }: compressed once per change of the file

  async function load(file, encoding) {
    const { mtimeMs } = await fs.stat(file);
    const key = `${encoding} ${file}`;
    const have = ready.get(key);
    if (have?.mtimeMs === mtimeMs) return have;
    const raw = await fs.readFile(file);
    const etag = `"${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24)}-${encoding}"`;
    const entry = { mtimeMs, etag, body: await ENCODERS[encoding](raw) };
    ready.set(key, entry);
    return entry;
  }

  return async (req, res, next) => {
    const name = req.path === '/' ? '/index.html' : req.path;
    if (!['GET', 'HEAD'].includes(req.method) || !TEXT_FILE.test(name) || name.includes('..')) return next();
    const encoding = req.acceptsEncodings('br') || req.acceptsEncodings('gzip'); // browsers name gzip first, but br is smaller
    if (!encoding) return next();
    let entry;
    try {
      entry = await load(path.join(dir, name), encoding);
    } catch {
      return next(); // no such file: express.static answers
    }
    res.vary('Accept-Encoding');
    // The browser asks again each time and gets a short "not changed" (304) while it's the same.
    res.set({ 'Content-Encoding': encoding, 'Cache-Control': 'public, max-age=0', ETag: entry.etag });
    res.type(path.extname(name)).send(entry.body);
  };
}
