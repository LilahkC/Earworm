// Finds the player's deezer.com tab (opening one, pinned, when the game asks to connect) and
// passes the game's commands to it.
const DEEZER = 'https://www.deezer.com/*';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deezerTab(open) {
  const tabs = await chrome.tabs.query({ url: DEEZER });
  let tab = tabs.find((t) => !t.discarded) || tabs[0] || null;
  if (tab?.discarded) await chrome.tabs.reload(tab.id); // put to sleep by the browser: wake it up
  if (!tab && open) tab = await chrome.tabs.create({ url: 'https://www.deezer.com/', active: false, pinned: true });
  return tab;
}

async function send(tabId, msg, tries) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, msg);
      if (r) return r;
    } catch {
      // the tab is still loading
    }
    if (i < tries - 1) await sleep(500);
  }
  return { ok: false, error: 'no-player' };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    // After a game: reload the Deezer tab, so the game's last song doesn't stay in the computer's
    // media controls (paused, ready to resume). It comes back with nothing playing.
    if (msg.cmd === 'reset') {
      const tab = await deezerTab(false);
      if (tab) await chrome.tabs.reload(tab.id);
      return { ok: true };
    }
    const connect = msg.cmd === 'connect';
    const tab = await deezerTab(connect);
    if (!tab) return { ok: false, error: 'no-tab' };
    return send(tab.id, msg, connect ? 40 : 2);
  })().then(reply, (e) => reply({ ok: false, error: String(e?.message || e) }));
  return true; // answers later
});
