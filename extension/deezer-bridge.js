// On deezer.com: passes the extension's commands to deezer-page.js (which runs in the page,
// where Deezer's player is) and its answers back.
let seq = 0;
const waiting = new Map();

window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.earworm !== 'dz-reply') return;
  waiting.get(e.data.id)?.(e.data.result);
  waiting.delete(e.data.id);
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const id = ++seq;
  const timer = setTimeout(() => {
    waiting.delete(id);
    reply({ ok: false, error: 'timeout' });
  }, 15000);
  waiting.set(id, (result) => {
    clearTimeout(timer);
    reply(result || { ok: false, error: 'no-answer' });
  });
  window.postMessage({ earworm: 'dz-call', id, cmd: msg.cmd, args: msg.args || {} }, location.origin);
  return true;
});
