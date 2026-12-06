// Runs inside deezer.com, next to Deezer's own player (window.dzPlayer), and drives it for the
// game: load a song at a point (muted, then paused), start it, report where it is, seek, stop.
// While a game runs, the tab's title hides the song's name.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const player = () => window.dzPlayer;
  const MASK = 'Deezer · Earworm game';
  let inGame = false;

  const keepTitle = () => {
    if (inGame && document.title !== MASK) document.title = MASK;
  };
  new MutationObserver(keepTitle).observe(document.documentElement, { subtree: true, childList: true, characterData: true });

  async function waitFor(test, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try {
        if (test()) return true;
      } catch {
        // the player isn't there yet
      }
      await sleep(25);
    }
    return false;
  }

  const setMuted = (d, muted) => {
    if (!!d.isMuted() !== muted) d.control.mute(muted); // mute() switches
  };
  const fraction = (d, ms) => Math.min(0.995, Math.max(0, ms / 1000 / (d.getDuration() || 1)));
  // Deezer's seek lands a few hundred ms off (it snaps to its own steps): seek, see where it
  // landed, and correct once for the difference.
  async function seekTo(d, ms) {
    const t0 = Date.now();
    const playing = d.isPlaying();
    const before = d.getPosition();
    d.control.seek(fraction(d, ms));
    await waitFor(() => Math.abs(d.getPosition() - before) > 0.05, 800);
    await sleep(60);
    const expected = ms + (playing ? Date.now() - t0 : 0);
    const err = d.getPosition() * 1000 - expected;
    if (Math.abs(err) > 120) {
      const t1 = Date.now();
      d.control.seek(fraction(d, expected - err + (playing ? 60 : 0)));
      await waitFor(() => Math.abs(d.getPosition() * 1000 - (expected + (playing ? Date.now() - t1 : 0))) < 150, 600);
    }
  }

  async function pause(d) {
    for (let i = 0; i < 3 && (d.isPlaying() || !d.isPaused()); i++) {
      d.control.pause();
      if (await waitFor(() => !d.isPlaying(), 700)) return;
    }
  }

  const hideSong = () => {
    try {
      if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    } catch {
      // not supported
    }
  };

  const commands = {
    async connect() {
      const ok = await waitFor(() => player()?.control && typeof player().play === 'function', 10000);
      if (!ok) return { ok: false, error: 'no-player' };
      return { ok: true, limited: !!player().isLimited() };
    },

    // During the countdown: the song, at its starting point, paused and ready.
    async load({ id, positionMs }) {
      const d = player();
      if (!d?.control) return { ok: false, error: 'no-player' };
      id = String(id);
      inGame = true;
      keepTitle();
      setMuted(d, true);
      try {
        if (String(d.getSongId()) !== id || !(d.isPlaying() || d.isPaused())) {
          await d.play({ type: 'track', id, autoplay: true, context: { ID: id, TYPE: 'track', CONTEXT_ID: id } });
          const started = await waitFor(() => String(d.getSongId()) === id && d.isPlaying(), 7000);
          if (!started) return { ok: false, error: String(d.getSongId()) === id ? 'blocked' : 'unavailable' };
        }
        hideSong();
        await pause(d);
        await seekTo(d, positionMs);
        return { ok: true, limited: !!d.isLimited(), durationMs: Math.round(d.getDuration() * 1000) };
      } finally {
        setMuted(d, false);
      }
    },

    play() {
      player().control.play();
      return { ok: true };
    },

    position() {
      const d = player();
      return { ok: true, songId: String(d.getSongId()), playing: !!d.isPlaying(), positionMs: d.getPosition() * 1000, at: Date.now() };
    },

    async seek({ positionMs }) {
      await seekTo(player(), positionMs);
      return { ok: true };
    },

    async stop() {
      const d = player();
      inGame = false;
      if (d?.control) await pause(d);
      return { ok: true };
    },
  };

  window.addEventListener('message', async (e) => {
    if (e.source !== window || e.data?.earworm !== 'dz-call') return;
    let result;
    try {
      const run = commands[e.data.cmd];
      result = run ? await run(e.data.args || {}) : { ok: false, error: 'unknown command' };
    } catch (err) {
      result = { ok: false, error: String(err?.message || err) };
    }
    window.postMessage({ earworm: 'dz-reply', id: e.data.id, result }, location.origin);
  });
})();
