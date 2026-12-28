// The backup public link, for when Cloudflare refuses or is slow: Tunnelmole (tunnelmole.com),
// free and without an account. Its client's protocol (MIT, github.com/robbie-cahill/tunnelmole-client)
// is one WebSocket: the service sends each visitor's request as JSON, and gets the answer back.
//
// Two things to know:
//  - the link contains this computer's internet address, so the launcher asks before using it
//  - visitors' WebSockets don't get through: Socket.IO goes on with plain requests by itself
import http from 'node:http';
import crypto from 'node:crypto';
import WebSocket from 'ws'; // comes with Socket.IO

const SERVICE = 'wss://service.tunnelmole.com:8083';
const PING_MS = 30_000;

/**
 * The headers of a visitor's request, as the game gets them. Everything arrives from this computer
 * (127.0.0.1), like the host's own browser: the public address and "forwarded for" are what tells a
 * friend from the host (isHostRequest in server.js), so they are set here, whatever was sent.
 */
export function visitorHeaders(headers, hostname) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const key = name.toLowerCase();
    if (!['host', 'connection', 'upgrade', 'transfer-encoding', 'content-length'].includes(key)) out[key] = value;
  }
  out.host = hostname;
  out['x-forwarded-for'] ||= 'visitor';
  return out;
}

/** One visitor's request, passed on to the game → { statusCode, headers, body }. */
function askGame(port, hostname, { url, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const content = Buffer.from(body || '', 'base64');
    const sent = visitorHeaders(headers, hostname);
    if (content.length) sent['content-length'] = content.length;
    const path = String(url || '/').startsWith('/') ? String(url || '/') : '/';
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: sent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(content);
  });
}

/**
 * Open the link to the game on `port` → { url, close }. `onClose` is called if it stops later (a new
 * one would have another address).
 */
export function openBackupLink(port, onClose, { service = SERVICE, wait = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(service);
    let hostname = null;
    let closing = false;
    let alive = true;
    const giveUp = setTimeout(() => fail(new Error('the backup service didn’t answer')), wait);
    const ping = setInterval(() => {
      if (!alive) return ws.terminate(); // no answer to the last one: the connection is dead
      alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, PING_MS);
    const fail = (e) => {
      closing = true;
      clearTimeout(giveUp);
      clearInterval(ping);
      ws.terminate();
      reject(e);
    };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'initialise', clientId: crypto.randomUUID(), connectionInfo: { isCli: false, isNpm: false } })));
    ws.on('pong', () => { alive = true; });
    ws.on('message', async (data) => {
      alive = true;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (m.type === 'hostnameAssigned' && !hostname) {
        if (!/^[a-z0-9.-]+\.tunnelmole\.(net|com)$/.test(m.hostname)) return fail(new Error('the backup service gave no usable link'));
        hostname = m.hostname;
        clearTimeout(giveUp);
        resolve({ url: `https://${hostname}`, close() { closing = true; clearInterval(ping); ws.close(); } });
      } else if (m.type === 'forwardedRequest' && hostname) {
        const r = await askGame(port, hostname, m).catch(() => ({ statusCode: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('The game didn’t answer.') }));
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'forwardedResponse', requestId: m.requestId, url: m.url, statusCode: r.statusCode, headers: r.headers, body: r.body.toString('base64') }));
        }
      }
    });
    ws.on('error', (e) => { if (!hostname) fail(new Error(`the backup service can’t be reached: ${e.message}`)); });
    ws.on('close', () => {
      clearInterval(ping);
      if (closing) return;
      if (hostname) onClose?.();
      else fail(new Error('the backup service closed the connection'));
    });
  });
}
