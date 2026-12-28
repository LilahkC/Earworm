// Visual effects: the turntable (spinning record + audio-reactive ring), confetti,
// the blurred album-art ambience, the home cover wall, count-ups and list reordering.
// Everything checks prefers-reduced-motion and degrades to a still picture.

const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
export const reducedMotion = () => motionQuery.matches;

export const PALETTE = ['#d4ff3a', '#5ce1e6', '#ff5d73', '#b18cff'];

// ---------------------------------------------------------------- images & colors

const images = new Map();
export function loadImage(url) {
  if (!url) return Promise.resolve(null);
  if (!images.has(url)) {
    images.set(url, new Promise((resolve) => {
      const im = new Image();
      im.crossOrigin = 'anonymous'; // cover CDNs send CORS headers, so we can read pixels
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = url;
    }));
  }
  return images.get(url);
}

const colors = new Map();
/** A vivid, readable-on-dark color taken from an album cover. */
export async function coverColor(url) {
  if (!url) return null;
  if (colors.has(url)) return colors.get(url);
  const im = await loadImage(url);
  let color = null;
  if (im) {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 24;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(im, 0, 0, 24, 24);
      const d = x.getImageData(0, 0, 24, 24).data;
      const buckets = new Map();
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        if (max < 45 || min > 235) continue; // skip near-black / near-white
        const key = `${r >> 5},${g >> 5},${b >> 5}`;
        const e = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0, s: 0 };
        e.r += r; e.g += g; e.b += b; e.n++; e.s += (max - min) / max;
        buckets.set(key, e);
      }
      let best = null, bestScore = -1;
      for (const e of buckets.values()) {
        const score = e.n * (0.25 + e.s / e.n);
        if (score > bestScore) { bestScore = score; best = e; }
      }
      if (best) color = readable(best.r / best.n, best.g / best.n, best.b / best.n);
    } catch { /* image without CORS: keep the default */ }
  }
  colors.set(url, color);
  return color;
}

function readable(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0;
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  // Always bright and saturated enough to glow on the dark theme.
  return `hsl(${Math.round(h)} ${Math.round(Math.max(55, s * 100))}% ${Math.round(Math.min(72, Math.max(60, l * 100)))}%)`;
}

// ---------------------------------------------------------------- turntable

const BARS = 72;

export class Turntable {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'turntable';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx = this.canvas.getContext('2d');
    this.mode = 'idle'; // idle | loading | countdown | question | reveal
    this.accent = PALETTE[0];
    this.cover = null;
    this.coverUrl = null;
    this.orbit = [];
    this.orbitUrls = new Set();
    this.analyser = null;
    this.freq = null;
    this.levels = new Float32Array(BARS);
    this.angle = 0;
    this.speed = 0;
    this.arm = 0;
    this.labelFlip = 1;
    this.last = performance.now();
    const loop = (t) => {
      this.frame(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  mount(slot) {
    if (this.canvas.parentNode !== slot) slot.append(this.canvas);
  }

  setAnalyser(analyser) {
    this.analyser = analyser;
    this.freq = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  }

  set({ mode, accent, cover, covers }) {
    if (mode && mode !== this.mode) {
      if (mode === 'reveal') this.labelFlip = 0; // label flips over to show the cover…
      this.grow = 0; // …then the cover grows to fill the record
      this.mode = mode;
    }
    if (accent) this.accent = accent;
    if (cover !== undefined && cover !== this.coverUrl) {
      this.coverUrl = cover;
      this.cover = null;
      loadImage(cover).then((im) => { if (this.coverUrl === cover) this.cover = im; });
    }
    if (covers) {
      for (const url of covers) {
        if (this.orbitUrls.has(url)) continue;
        this.orbitUrls.add(url);
        loadImage(url).then((im) => im && this.orbit.push({ im, seed: Math.random() }));
      }
    }
  }

  clearOrbit() {
    this.orbit = [];
    this.orbitUrls.clear();
  }

  frame(t) {
    const dt = Math.min(0.05, (t - this.last) / 1000);
    this.last = t;
    if (!this.canvas.isConnected) return;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (!w || !h) return;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const S = Math.min(w, h);
    const R = S * 0.3;
    ctx.translate(w / 2, h / 2);

    const still = reducedMotion();
    const playing = this.mode === 'question' || this.mode === 'reveal' || this.mode === 'countdown';
    const target = this.mode === 'idle' ? 0.12 : this.mode === 'reveal' ? 0.4 : 0.55;
    this.speed += (target - this.speed) * Math.min(1, dt * 2);
    if (!still) this.angle += this.speed * Math.PI * 2 * dt;
    this.arm += ((playing ? 1 : 0) - this.arm) * Math.min(1, dt * 3);
    this.labelFlip = Math.min(1, this.labelFlip + dt * 2.5);
    if (this.mode === 'reveal' && this.labelFlip >= 1 && this.cover) this.grow = still ? 1 : Math.min(1, (this.grow || 0) + dt * 1.8);

    this.updateLevels(t, dt, still);
    this.drawBars(ctx, R, S);
    if (this.mode === 'loading') this.drawOrbit(ctx, R, S, t, still);
    this.drawRecord(ctx, R);
    this.drawArm(ctx, R);
  }

  updateLevels(t, dt, still) {
    let real = false;
    if (this.analyser && this.mode !== 'loading' && this.mode !== 'idle') {
      this.analyser.getByteFrequencyData(this.freq);
      let sum = 0;
      for (let i = 0; i < this.freq.length; i++) sum += this.freq[i];
      real = sum > this.freq.length * 6; // silent (e.g. Spotify playback) -> animated fallback
    }
    const energy = { idle: 0.15, loading: 0.55, countdown: 0.45, question: 1, reveal: 0.75 }[this.mode] ?? 0.3;
    const sec = t / 1000;
    const beat = Math.pow(Math.max(0, Math.sin(sec * Math.PI * 2 * 2)), 8); // ~120 bpm kick
    for (let i = 0; i < BARS; i++) {
      let v;
      if (still) {
        v = 0.25 + 0.2 * Math.sin(i * 0.9) ** 2;
      } else if (real) {
        // mirror the low/mid spectrum around the circle
        const k = i < BARS / 2 ? i : BARS - 1 - i;
        const bin = Math.floor(Math.pow(k / (BARS / 2), 1.6) * this.freq.length * 0.7);
        v = this.freq[bin] / 255;
      } else {
        const wave = 0.5 + 0.5 * Math.sin(sec * 3.1 + i * 0.7) * Math.sin(sec * 1.3 + i * 0.23);
        v = energy * (0.18 + 0.5 * wave * (0.6 + 0.4 * Math.sin(sec * 7 + i)) + 0.45 * beat * (i % 3 === 0 ? 1 : 0.6));
      }
      this.levels[i] += (v - this.levels[i]) * Math.min(1, dt * 14);
    }
  }

  drawBars(ctx, R, S) {
    const inner = R * 1.1;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(2, S * 0.013);
    for (let i = 0; i < BARS; i++) {
      const a = (i / BARS) * Math.PI * 2 - Math.PI / 2;
      const len = S * 0.012 + this.levels[i] * S * 0.15;
      ctx.strokeStyle = this.mode === 'reveal' ? this.accent : PALETTE[Math.floor((i / BARS) * PALETTE.length * 2) % PALETTE.length];
      ctx.globalAlpha = 0.55 + 0.45 * Math.min(1, this.levels[i] * 1.5);
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
      ctx.lineTo(Math.cos(a) * (inner + len), Math.sin(a) * (inner + len));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // soft glow under the record
    const glow = ctx.createRadialGradient(0, 0, R * 0.8, 0, 0, R * 1.45);
    glow.addColorStop(0, hexA(this.accent, 0.28));
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, R * 1.45, 0, Math.PI * 2);
    ctx.fill();
  }

  drawOrbit(ctx, R, S, t, still) {
    const n = this.orbit.length;
    if (!n) return;
    const sec = t / 1000;
    this.orbit.forEach((o, i) => {
      // each cover spirals in from the edge and dissolves into the record: the blend
      const phase = still ? 0.2 + 0.6 * (i / n) : (sec * 0.22 + o.seed) % 1;
      const ang = o.seed * Math.PI * 2 + (still ? 0 : sec * 0.6) + phase * 2.4;
      const r = R * 1.5 - phase * R * 1.1;
      const size = S * 0.1 * (1 - phase * 0.55);
      ctx.save();
      ctx.globalAlpha = phase > 0.8 ? (1 - phase) / 0.2 : Math.min(1, phase * 6);
      ctx.translate(Math.cos(ang) * r, Math.sin(ang) * r);
      ctx.rotate(ang + phase * 3);
      roundRect(ctx, -size / 2, -size / 2, size, size, size * 0.16);
      ctx.clip();
      ctx.drawImage(o.im, -size / 2, -size / 2, size, size);
      ctx.restore();
    });
    ctx.globalAlpha = 1;
  }

  /** The black disc and its grooves, drawn once per size: round, so they look the same at any angle. */
  discOf(R) {
    if (this.disc?.R === R) return this.disc.canvas;
    const canvas = document.createElement('canvas');
    // Same parity as the turntable: the centre falls on the same part of a pixel, so it stays sharp.
    canvas.width = Math.ceil(R + 1) * 2 + (this.canvas.width % 2);
    canvas.height = Math.ceil(R + 1) * 2 + (this.canvas.height % 2);
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.fillStyle = '#0c0912';
    ctx.fill();
    ctx.lineWidth = Math.max(1, R * 0.006);
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    for (let r = R * 0.46; r < R * 0.97; r += R * 0.034) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    this.disc = { R, canvas };
    return canvas;
  }

  drawRecord(ctx, R) {
    const disc = this.discOf(R);
    ctx.drawImage(disc, -disc.width / 2, -disc.height / 2);
    ctx.save();
    ctx.rotate(this.angle);
    for (const a of [0.4, 0.4 + Math.PI]) {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, R * 0.98, a - 0.28, a + 0.28);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,255,255,0.045)';
      ctx.fill();
    }
    // label: colored "?" while guessing, the album cover once revealed
    const flip = this.mode === 'reveal' ? Math.abs(Math.cos(this.labelFlip * Math.PI)) : 1;
    const showCover = this.mode === 'reveal' && this.cover && this.labelFlip > 0.5;
    const g = showCover ? 1 - Math.pow(1 - (this.grow || 0), 3) : 0;
    const L = R * (0.4 + 0.46 * g);
    ctx.save();
    ctx.scale(flip || 0.001, 1);
    ctx.beginPath();
    ctx.arc(0, 0, L, 0, Math.PI * 2);
    if (showCover) {
      ctx.clip();
      ctx.drawImage(this.cover, -L, -L, L * 2, L * 2);
    } else {
      ctx.fillStyle = this.accent;
      ctx.fill();
      if (this.mode === 'question' || this.mode === 'loading') {
        ctx.fillStyle = '#140f1d';
        ctx.font = `800 ${Math.round(L * 1.05)}px "Bricolage Grotesque", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(this.mode === 'loading' ? '♫' : '?', 0, L * 0.06);
      }
    }
    ctx.restore();
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.035, 0, Math.PI * 2);
    ctx.fillStyle = '#ece6f7';
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = R * 0.012;
    ctx.stroke();
  }

  drawArm(ctx, R) {
    const px = R * 1.28, py = -R * 1.18, len = R * 1.55;
    const lifted = (95 * Math.PI) / 180, onRecord = (110 * Math.PI) / 180;
    const a = lifted + (onRecord - lifted) * this.arm;
    const hx = px + Math.cos(a) * len, hy = py + Math.sin(a) * len;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#cfc6de';
    ctx.lineWidth = R * 0.045;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(hx, hy);
    ctx.stroke();
    ctx.save();
    ctx.translate(hx, hy);
    ctx.rotate(a);
    ctx.fillStyle = '#ece6f7';
    roundRect(ctx, -R * 0.04, -R * 0.07, R * 0.16, R * 0.14, R * 0.03);
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(px, py, R * 0.1, 0, Math.PI * 2);
    ctx.fillStyle = '#2c223e';
    ctx.fill();
    ctx.strokeStyle = '#cfc6de';
    ctx.lineWidth = R * 0.03;
    ctx.stroke();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function hexA(color, a) {
  if (color.startsWith('#')) {
    const n = parseInt(color.slice(1), 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
  }
  return color.replace(/\)$/, ` / ${a})`); // hsl(h s l) -> hsl(h s l / a)
}

// ---------------------------------------------------------------- confetti

let confettiCanvas = null;
let pieces = [];
let running = false;

export function confetti({ x = innerWidth / 2, y = innerHeight / 3, count = 90, spread = 1.6, power = 11, rain = false, colors: cs = PALETTE } = {}) {
  if (reducedMotion()) return;
  if (!confettiCanvas) {
    confettiCanvas = document.createElement('canvas');
    confettiCanvas.className = 'confetti';
    confettiCanvas.setAttribute('aria-hidden', 'true');
    document.body.append(confettiCanvas);
  }
  for (let i = 0; i < count; i++) {
    const a = -Math.PI / 2 + (Math.random() - 0.5) * spread * 2;
    const v = power * (0.45 + Math.random() * 0.75);
    pieces.push({
      x: rain ? Math.random() * innerWidth : x,
      y: rain ? -20 - Math.random() * innerHeight * 0.6 : y,
      vx: rain ? (Math.random() - 0.5) * 2 : Math.cos(a) * v,
      vy: rain ? 2 + Math.random() * 3 : Math.sin(a) * v,
      rot: Math.random() * 6,
      vr: (Math.random() - 0.5) * 0.35,
      w: 6 + Math.random() * 6,
      h: 9 + Math.random() * 9,
      c: cs[i % cs.length],
      life: 0,
    });
  }
  if (!running) {
    running = true;
    requestAnimationFrame(stepConfetti);
  }
}

function stepConfetti() {
  const c = confettiCanvas;
  const dpr = Math.min(2, devicePixelRatio || 1);
  if (c.width !== innerWidth * dpr || c.height !== innerHeight * dpr) {
    c.width = innerWidth * dpr;
    c.height = innerHeight * dpr;
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const p of pieces) {
    p.vy += 0.22;
    p.vx *= 0.985;
    p.x += p.vx;
    p.y += p.vy;
    p.rot += p.vr;
    p.life++;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    ctx.scale(1, Math.cos(p.life * 0.15));
    ctx.fillStyle = p.c;
    ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
    ctx.restore();
  }
  pieces = pieces.filter((p) => p.y < innerHeight + 40 && p.life < 500);
  if (pieces.length) requestAnimationFrame(stepConfetti);
  else {
    running = false;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
  }
}

// ---------------------------------------------------------------- ambient background

export class Ambient {
  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'ambient';
    this.el.setAttribute('aria-hidden', 'true');
    this.layers = [0, 1].map(() => {
      const d = document.createElement('div');
      d.className = 'ambient-layer';
      this.el.append(d);
      return d;
    });
    this.cur = 0;
    this.key = null;
    document.body.prepend(this.el);
  }

  /** Crossfade to a new background (a CSS `background` value), identified by `key`. */
  set(key, background) {
    if (key === this.key) return;
    this.key = key;
    const next = this.layers[1 - this.cur];
    next.style.background = background || 'none';
    next.classList.toggle('on', !!background);
    this.layers[this.cur].classList.remove('on');
    this.cur = 1 - this.cur;
  }
}

// ---------------------------------------------------------------- home cover wall

export function coverWall(urls) {
  const wall = document.createElement('div');
  wall.className = 'wall';
  wall.setAttribute('aria-hidden', 'true');
  for (let row = 0; row < 4; row++) {
    const r = document.createElement('div');
    r.className = `wall-row ${row % 2 ? 'rev' : ''}`;
    const slice = [...urls.slice(row * 7), ...urls.slice(0, row * 7)].slice(0, 14);
    for (const u of [...slice, ...slice]) {
      const img = document.createElement('img');
      img.src = u;
      img.alt = '';
      img.loading = 'lazy';
      r.append(img);
    }
    wall.append(r);
  }
  return wall;
}

// ---------------------------------------------------------------- small motion helpers

export function countUp(el, from, to, ms = 900) {
  if (reducedMotion() || from === to) {
    el.textContent = Number(to).toLocaleString();
    return;
  }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = Math.round(from + (to - from) * e).toLocaleString();
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Snapshot positions of keyed elements, then call the returned function after the DOM changed. */
export function flip(selector) {
  const before = new Map([...document.querySelectorAll(selector)].map((el) => [el.dataset.id, el.getBoundingClientRect().top]));
  return () => {
    if (reducedMotion()) return;
    for (const el of document.querySelectorAll(selector)) {
      const top = before.get(el.dataset.id);
      if (top === undefined) continue;
      const dy = top - el.getBoundingClientRect().top;
      if (Math.abs(dy) < 2) continue;
      el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 600, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  };
}
