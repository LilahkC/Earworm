// On Earworm game pages: lets the game talk to this extension, which plays its songs in the
// player's deezer.com tab. Messages from the page go to the background worker and back.
const VERSION = chrome.runtime.getManifest().version;
document.documentElement.dataset.earwormDeezer = VERSION;

window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.earworm !== 'ext-call') return;
  const { id, cmd, args } = e.data;
  const answer = (result) => window.postMessage({ earworm: 'ext-reply', id, result }, location.origin);
  chrome.runtime.sendMessage({ cmd, args }).then(answer, (err) => answer({ ok: false, error: String(err?.message || err) }));
});

const hello = () => window.postMessage({ earworm: 'ext-hello', version: VERSION }, location.origin);
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hello, { once: true });
else hello();
