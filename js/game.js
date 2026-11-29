// A singing session: scrolling note lanes per singer, pitch tracking, scoring, playback.
import { makeClock, midiName } from './parsers.js';
import { PitchDetector, freqToMidi, levelOf } from './pitch.js';
import { syncClock } from './sync.js';

export const DIFFICULTIES = ['Easy', 'Medium', 'Hard'];
const TOLERANCE = [2, 1, 0]; // semitones of slack (UltraStar-style)
export const RANKS = [
  [0, 'Humming along'], [2000, 'Shower singer'], [4000, 'Back row'], [5000, 'Section member'],
  [6000, 'Solid singer'], [7000, 'Section leader'], [8000, 'Soloist'], [9000, 'Maestro'],
];
export const rankFor = score => RANKS.reduce((r, [s, n]) => (score >= s ? n : r), RANKS[0][1]);

const wrap = d => ((((d + 6) % 12) + 12) % 12) - 6; // octave-independent difference in [-6, 6)
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lowerBound = (arr, v, key) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; const x = key ? arr[m][key] : arr[m]; if (x < v) lo = m + 1; else hi = m; } return lo; };

function feedbackFor(acc) {
  if (acc >= 0.95) return ['Perfect!', '#ffe14d'];
  if (acc >= 0.8) return ['Great!', '#7dff9b'];
  if (acc >= 0.6) return ['Good', '#7fd8ff'];
  if (acc >= 0.4) return ['OK', '#d0d0ff'];
  if (acc >= 0.15) return ['Keep going', '#ff9f80'];
  return ['Missed', '#ff6b6b'];
}

export class Session {
  constructor({ engine, song, settings, players, canvas, audioBlob, sync, onEnd, onPass, onMeasure }) {
    Object.assign(this, { engine, song, settings, players, canvas, onEnd, onPass, onMeasure });
    this.ctx = engine.ensure();
    this.g = canvas.getContext('2d');
    const s = settings;
    const bpm = parseFloat(s.bpm) || 0;
    // Synced: beats map straight to times in the recording, so the notes follow its tempo.
    this.synced = sync?.length > 1 && !(bpm > 0);
    const C = (this.clock = this.synced ? syncClock(sync) : makeClock(song, bpm));
    this.measureBeats = song.measures.map(m => m.beat);
    this.measureTimes = song.measures.map(m => C.toSec(m.beat));
    this.tracks = song.tracks.map((tr, i) => ({
      i, name: tr.name, range: tr.range, ptr: 0,
      notes: tr.notes.map(n => ({ t0: C.toSec(n.start), t1: C.toSec(n.end), midi: n.midi, lyric: n.lyric, line: n.line, beat: n.start })),
    }));
    const M = song.measures.length;
    this.startM = clamp(s.startM | 0, 0, M - 1);
    this.endM = clamp(s.endM ?? M - 1, this.startM, M - 1);
    this.startSec = this.measureTimes[this.startM];
    this.endSec = this.endM + 1 < M ? this.measureTimes[this.endM + 1] : C.toSec(song.endBeat);
    this.rate = (s.tempo || 100) / 100;
    this.tol = TOLERANCE[s.difficulty] ?? 1;
    this.latency = (+s.latency || 0) / 1000;
    this.trackGains = this.tracks.map((t, i) => {
      const g = this.ctx.createGain();
      g.gain.value = s.volumes?.[i] ?? 0.7;
      g.connect(engine.master);
      return g;
    });
    if (audioBlob) {
      this.audioUrl = URL.createObjectURL(audioBlob);
      this.audio = new Audio(this.audioUrl);
      this.audio.preservesPitch = true;
      this.audioGain = this.ctx.createGain();
      this.audioGain.gain.value = s.audioVolume ?? 0.8;
      this.ctx.createMediaElementSource(this.audio).connect(this.audioGain);
      this.audioGain.connect(engine.master);
    }
    this.lanes = players.map(p => {
      const ids = (Array.isArray(p.trackIndex) ? p.trackIndex : [p.trackIndex]).filter(i => this.tracks[i]);
      return { player: p, track: this.combineTracks(ids), trackIds: ids };
    });
    if (!this.lanes.length) {
      const vol = s.volumes || {};
      const tr = this.tracks.find(t => (vol[t.i] ?? 0.7) > 0) || this.tracks[0];
      this.lanes.push({ player: { name: 'Listening', color: '#9aa4ff' }, track: tr, listen: true });
    }
    this.passes = [];
    this.paused = false;
    this.running = false;
  }

  // Several fragments sung as one part: notes merged in time order, overlaps trimmed.
  combineTracks(ids) {
    if (ids.length === 1) return this.tracks[ids[0]];
    const all = ids.flatMap(i => this.tracks[i].notes.map(n => ({ ...n, line: i * 100000 + n.line }))).sort((a, b) => a.t0 - b.t0);
    const notes = [];
    for (const n of all) {
      const prev = notes[notes.length - 1];
      if (prev && n.t0 < prev.t1 - 1e-3) {
        if (n.t0 - prev.t0 < 1e-3) continue;
        prev.t1 = n.t0;
      }
      notes.push(n);
    }
    let lo = 127, hi = 0;
    for (const n of notes) { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); }
    return { i: -1, name: ids.map(i => this.tracks[i].name).join(' + '), range: [lo, hi], notes };
  }

  async init() {
    const errors = [];
    for (const lane of this.lanes) {
      if (lane.listen) continue;
      try {
        lane.analyser = await this.engine.getInput(lane.player.deviceId || '', lane.player.channel || 'mono');
        lane.buf = new Float32Array(lane.analyser.fftSize);
        lane.detector = new PitchDetector(this.ctx.sampleRate, this.engine.sensitivity);
      } catch (e) {
        lane.error = 'mic unavailable';
        errors.push(`${lane.player.name}: ${e.message}`);
      }
    }
    return errors;
  }

  // ---------------------------------------------------------------- transport
  songTime() {
    if (this.paused) return this.pauseSong;
    return this.anchorSong + (this.ctx.currentTime - this.anchorCtx) * this.rate;
  }
  ctxTimeFor(s) { return this.anchorCtx + (s - this.anchorSong) / this.rate; }

  start() {
    this.running = true;
    this.begin();
    const loop = () => { if (!this.running) return; this.raf = requestAnimationFrame(loop); this.frame(); };
    this.raf = requestAnimationFrame(loop);
  }

  begin() {
    this.engine.stopAllTones();
    this.paused = false;
    const C = this.clock;
    const b0 = this.measureBeats[this.startM];
    const sig = [...this.song.timeSigs].reverse().find(t => t.beat <= b0 + 1e-6) || { num: 4, den: 4 };
    const clickBeats = 4 / sig.den;
    const clickSec = C.toSec(b0 + clickBeats) - C.toSec(b0);
    const clicks = this.settings.countIn ? sig.num : 0;
    this.clickSec = clickSec;
    const countIn = clicks * clickSec;
    this.anchorCtx = this.ctx.currentTime + 0.15;
    this.anchorSong = this.startSec - countIn;
    this.lastT = this.anchorSong;
    for (let i = 0; i < clicks; i++) this.engine.click(this.anchorCtx + (i * clickSec) / this.rate, i === 0);
    this.resetPointers(this.startSec);
    this.resetScoring();
    if (this.audio) { this.audio.pause(); this.audio.playbackRate = this.rate; }
  }

  resetPointers(t) {
    for (const tr of this.tracks) tr.ptr = lowerBound(tr.notes, t - 1e-4, 't0');
  }

  pause() {
    if (this.paused || !this.running) return;
    this.pauseSong = this.songTime();
    this.paused = true;
    this.engine.stopAllTones();
    if (this.audio) this.audio.pause();
  }

  resume() {
    if (!this.paused) return;
    const t = this.pauseSong;
    this.anchorCtx = this.ctx.currentTime + 0.1;
    this.anchorSong = t;
    this.lastT = t;
    this.paused = false;
    this.resetPointers(t);
  }

  setRate(r) {
    const t = this.songTime();
    this.rate = r;
    if (this.paused) { this.pauseSong = t; return; }
    this.engine.stopAllTones();
    this.anchorCtx = this.ctx.currentTime + 0.05;
    this.anchorSong = t;
    this.resetPointers(t);
    if (this.audio) this.audio.playbackRate = r;
  }

  setTrackVolume(i, v) { if (this.trackGains[i]) this.trackGains[i].gain.setTargetAtTime(v, this.ctx.currentTime, 0.03); }
  setAudioVolume(v) { if (this.audioGain) this.audioGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03); }

  restart() { this.begin(); }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.engine.stopAllTones();
    if (this.audio) { this.audio.pause(); this.audio.src = ''; }
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.trackGains.forEach(g => g.disconnect());
    if (this.audioGain) this.audioGain.disconnect();
  }

  // ---------------------------------------------------------------- scoring
  resetScoring() {
    for (const lane of this.lanes) {
      lane.notes = lane.track.notes
        .filter(n => n.t0 >= this.startSec - 1e-3 && n.t0 < this.endSec - 1e-4)
        .map(n => ({ ...n, t1: Math.min(n.t1, this.endSec), hit: 0, hits: [] }));
      lane.total = lane.notes.reduce((a, n) => a + (n.t1 - n.t0), 0) || 1;
      const lines = new Map();
      for (const n of lane.notes) {
        if (!lines.has(n.line)) lines.set(n.line, { notes: [], total: 0, end: 0, done: false, acc: 0 });
        const L = lines.get(n.line);
        L.notes.push(n); L.total += n.t1 - n.t0; L.end = Math.max(L.end, n.t1);
      }
      lane.lines = [...lines.values()];
      lane.ni = 0;
      lane.trace = [];
      lane.hist = [];
      lane.feedback = [];
      lane.score = 0;
      lane.current = null;
      lane.level = 0;
    }
  }

  noteScore(n) { const d = n.t1 - n.t0; return d > 0 ? Math.min(1, n.hit / (d * 0.85)) : 0; }
  lineAcc(L) { return L.notes.reduce((a, n) => a + this.noteScore(n) * (n.t1 - n.t0), 0) / (L.total || 1); }

  computeScore(lane) {
    const notesPart = lane.notes.reduce((a, n) => a + this.noteScore(n) * (n.t1 - n.t0), 0) / lane.total;
    const lineBonus = lane.lines.length ? lane.lines.reduce((a, L) => a + (L.done ? clamp((L.acc - 0.4) / 0.5, 0, 1) : 0), 0) / lane.lines.length : 0;
    return Math.round(9000 * notesPart + 1000 * lineBonus);
  }

  updateLane(lane, t, dt) {
    if (lane.listen || !lane.analyser) return;
    lane.analyser.getFloatTimeDomainData(lane.buf);
    const r = lane.detector.detect(lane.buf);
    lane.level = lane.level * 0.7 + r.rms * 0.3;
    let midi = r.freq ? freqToMidi(r.freq) : null;
    lane.hist.push(midi);
    if (lane.hist.length > 3) lane.hist.shift();
    const valid = lane.hist.filter(v => v != null).sort((a, b) => a - b);
    midi = midi != null && valid.length >= 2 ? valid[valid.length >> 1] : null;

    const tj = t - this.latency;
    const notes = lane.notes;
    while (lane.ni < notes.length && notes[lane.ni].t1 <= tj) lane.ni++;
    const next = notes[lane.ni];
    const active = next && next.t0 <= tj ? next : null;
    const ref = active ? active.midi : next ? next.midi : notes.length ? notes[notes.length - 1].midi : 60;
    let disp = null, hit = false;
    if (midi != null) disp = ref + wrap(midi - ref);
    if (active && midi != null && dt > 0 && tj >= this.startSec) {
      if (Math.abs(wrap(midi - active.midi)) <= this.tol + 0.5) {
        hit = true;
        active.hit += dt;
        const a = Math.max(active.t0, tj - dt);
        const last = active.hits[active.hits.length - 1];
        if (last && a - last[1] < 0.07) last[1] = tj; else active.hits.push([a, tj]);
      }
    }
    lane.current = { midi: disp, hit, raw: midi };
    lane.trace.push({ t: tj, m: disp, hit });
    while (lane.trace.length && lane.trace[0].t < tj - 10) lane.trace.shift();

    for (const L of lane.lines) {
      if (!L.done && L.end <= tj) {
        L.done = true;
        L.acc = this.lineAcc(L);
        const [txt, col] = feedbackFor(L.acc);
        lane.feedback.push({ txt, col, at: performance.now() });
      }
    }
    lane.score = this.computeScore(lane);
  }

  results() {
    return this.lanes.map(lane => {
      const acc = lane.notes.reduce((a, n) => a + this.noteScore(n) * (n.t1 - n.t0), 0) / lane.total;
      // weak spots per measure
      const stats = new Map();
      for (const n of lane.notes) {
        const mi = Math.max(0, lowerBound(this.measureBeats, n.beat + 1e-6) - 1);
        if (!stats.has(mi)) stats.set(mi, { total: 0, got: 0 });
        const st = stats.get(mi);
        st.total += n.t1 - n.t0; st.got += this.noteScore(n) * (n.t1 - n.t0);
      }
      const ms = [...stats.entries()].sort((a, b) => a[0] - b[0]);
      const groups = [];
      for (const [mi, st] of ms) {
        const acc = st.got / st.total;
        if (acc >= 0.6 || st.total < 0.25) { groups.push(null); continue; }
        const g = groups[groups.length - 1];
        if (g && mi - g.to <= 2 && mi - g.from < 4) { g.to = mi; g.got += st.got; g.total += st.total; }
        else groups.push({ from: mi, to: mi, got: st.got, total: st.total });
      }
      const weak = groups.filter(Boolean).map(g => ({ ...g, acc: g.got / g.total })).sort((a, b) => a.acc - b.acc).slice(0, 4).sort((a, b) => a.from - b.from);
      return {
        name: lane.player.name, color: lane.player.color, voice: lane.track.name, listen: !!lane.listen,
        score: lane.listen ? 0 : lane.score, acc, rank: rankFor(lane.score), weak,
      };
    });
  }

  finishPass() {
    const res = this.results();
    if (this.settings.loop) {
      this.passes.push(res);
      this.onPass?.(res, this.passes.length);
      this.begin();
    } else {
      this.running = false;
      cancelAnimationFrame(this.raf);
      this.engine.stopAllTones();
      if (this.audio) this.audio.pause();
      this.draw(this.endSec);
      this.onEnd?.(res);
    }
  }

  // ---------------------------------------------------------------- playback
  scheduleSynth(t) {
    const look = t + 0.35 * this.rate;
    const now = this.ctx.currentTime;
    for (const tr of this.tracks) {
      while (tr.ptr < tr.notes.length && tr.notes[tr.ptr].t0 < look) {
        const n = tr.notes[tr.ptr++];
        if (n.t0 < this.startSec - 1e-3 || n.t0 >= this.endSec) continue;
        const when = this.ctxTimeFor(n.t0);
        const dur = (Math.min(n.t1, this.endSec) - n.t0) / this.rate;
        if (when + dur < now) continue;
        this.engine.playTone(n.midi, Math.max(when, now), dur, this.trackGains[tr.i]);
      }
    }
  }

  syncAudio(t) {
    const a = this.audio;
    if (!a) return;
    const exp = (+this.settings.audioOffset || 0) + t;
    if (exp < 0 || t > this.endSec + 0.3 || (a.duration && exp >= a.duration)) { if (!a.paused) a.pause(); return; }
    if (a.paused) {
      if (!this.audioStarting) {
        this.audioStarting = true;
        a.currentTime = exp;
        a.playbackRate = this.rate;
        a.play().catch(() => {}).finally(() => { this.audioStarting = false; });
      }
      return;
    }
    // The recording leads: the notes are nudged to stay with it, so the two never drift apart.
    // Only a big gap (after a stall) makes the recording jump.
    const d = a.currentTime - exp;
    const now = performance.now();
    if (Math.abs(d) > 0.3) {
      if (now - (this.lastSync || 0) > 500) { this.lastSync = now; a.currentTime = exp; }
    } else if (Math.abs(d) > 0.005 && !a.seeking) {
      this.anchorSong += d * 0.1;
    }
  }

  frame() {
    if (this.paused) { this.draw(this.pauseSong); return; }
    const t = this.songTime();
    const dt = clamp(t - this.lastT, 0, 0.1);
    this.scheduleSynth(t);
    this.syncAudio(t);
    for (const lane of this.lanes) this.updateLane(lane, t, dt);
    this.lastT = t;
    const mi = Math.max(0, lowerBound(this.measureTimes, t + 1e-6) - 1);
    if (mi !== this.curMeasure) { this.curMeasure = mi; this.onMeasure?.(this.song.measures[mi]?.number ?? ''); }
    if (t >= this.endSec + 0.6) { this.finishPass(); return; }
    this.draw(t);
  }

  // ---------------------------------------------------------------- rendering
  draw(t) {
    const c = this.canvas, g = this.g;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const nowX = Math.round(W * 0.22);
    const pps = W / (this.settings.window || 9);
    const laneH = H / this.lanes.length;
    this.lanes.forEach((lane, i) => this.drawLane(lane, i, 0, i * laneH, W, laneH, t, nowX, pps));

    // count-in
    if (t < this.startSec && !this.paused) {
      const left = Math.ceil((this.startSec - t) / this.clickSec - 1e-6);
      g.fillStyle = 'rgba(255,255,255,0.9)';
      g.font = `700 ${Math.min(120, H / 3)}px system-ui, sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(String(left), W / 2, H / 2);
    }
    if (this.paused) {
      g.fillStyle = 'rgba(10,10,25,0.55)'; g.fillRect(0, 0, W, H);
      g.fillStyle = '#fff'; g.font = '700 42px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('Paused', W / 2, H / 2 - 14);
      g.font = '16px system-ui, sans-serif'; g.fillStyle = '#c9c9e8';
      g.fillText('Space to continue', W / 2, H / 2 + 22);
    }
  }

  drawLane(lane, idx, x, y, w, h, t, nowX, pps) {
    const g = this.g;
    const head = 30, lyr = 28;
    const top = y + head, bottom = y + h - lyr, ph = bottom - top;
    const color = lane.player.color || '#9aa4ff';
    g.fillStyle = idx % 2 ? '#121226' : '#16162e';
    g.fillRect(x, y, w, h);

    let [lo, hi] = lane.track.range;
    lo -= 2; hi += 2;
    if (hi - lo < 14) { const c = (hi + lo) / 2; lo = Math.floor(c - 7); hi = Math.ceil(c + 7); }
    const rows = hi - lo + 1, rowH = ph / rows;
    const yOf = m => bottom - (m - lo + 0.5) * rowH;
    const xOf = s => nowX + (s - t) * pps;
    const tL = t - nowX / pps, tR = t + (w - nowX) / pps;

    // pitch grid
    g.textAlign = 'left'; g.textBaseline = 'middle'; g.font = '11px system-ui, sans-serif';
    for (let m = lo; m <= hi; m++) {
      const yy = Math.round(yOf(m)) + 0.5;
      const isC = ((m % 12) + 12) % 12 === 0;
      g.strokeStyle = isC ? 'rgba(255,255,255,0.13)' : 'rgba(255,255,255,0.04)';
      g.beginPath(); g.moveTo(x, yy); g.lineTo(x + w, yy); g.stroke();
      if (isC || rowH > 14) { g.fillStyle = isC ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.2)'; g.fillText(midiName(m), x + 4, yy); }
    }

    // measures
    g.font = '11px system-ui, sans-serif'; g.textBaseline = 'top';
    for (let i = 0; i < this.measureTimes.length; i++) {
      const mt = this.measureTimes[i];
      if (mt < tL - 1 || mt > tR) continue;
      const xx = Math.round(xOf(mt)) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,0.1)';
      g.beginPath(); g.moveTo(xx, top); g.lineTo(xx, bottom); g.stroke();
      g.fillStyle = 'rgba(255,255,255,0.35)';
      g.fillText(this.song.measures[i].number, xx + 3, top + 2);
    }
    // outside the practice range
    g.fillStyle = 'rgba(0,0,0,0.35)';
    if (this.startSec > tL) g.fillRect(x, top, Math.max(0, xOf(this.startSec) - x), ph);
    if (this.endSec < tR) g.fillRect(xOf(this.endSec), top, w, ph);

    // other voices as ghosts
    if (this.settings.ghosts) {
      for (const tr of this.tracks) {
        if (tr === lane.track || lane.trackIds?.includes(tr.i)) continue;
        g.fillStyle = 'rgba(160,170,255,0.10)';
        for (const n of tr.notes) {
          if (n.t1 < tL || n.t0 > tR || n.midi < lo || n.midi > hi) continue;
          const bh = Math.max(4, Math.min(rowH * 0.5, 12));
          g.fillRect(xOf(n.t0), yOf(n.midi) - bh / 2, Math.max(2, (n.t1 - n.t0) * pps - 2), bh);
        }
      }
    }

    // notes of this voice
    const tj = t - this.latency;
    const notes = lane.notes || lane.track.notes;
    const bh = Math.max(8, Math.min(rowH * 0.8, 24));
    for (const n of notes) {
      if (n.t1 < tL || n.t0 > tR) continue;
      const x0 = xOf(n.t0), x1 = xOf(n.t1) - 2, yy = yOf(n.midi) - bh / 2;
      const active = n.t0 <= tj && tj < n.t1;
      const past = n.t1 <= tj;
      roundRect(g, x0, yy, Math.max(4, x1 - x0), bh, bh / 2);
      g.fillStyle = past ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.2)';
      g.fill();
      g.lineWidth = active ? 2.5 : 1.2;
      g.strokeStyle = active ? color : past ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.6)';
      g.stroke();
      if (n.hits && n.hits.length) {
        g.save();
        roundRect(g, x0, yy, Math.max(4, x1 - x0), bh, bh / 2);
        g.clip();
        g.fillStyle = color;
        for (const [a, b] of n.hits) g.fillRect(xOf(a), yy, Math.max(1, (b - a) * pps), bh);
        g.restore();
      }
    }

    // sung pitch trace
    g.lineWidth = 3; g.lineCap = 'round';
    let prev = null;
    for (const p of lane.trace || []) {
      if (p.m == null || p.t < tL) { prev = null; continue; }
      if (prev && Math.abs(prev.m - p.m) < 1.5 && p.t - prev.t < 0.1) {
        g.strokeStyle = p.hit ? color : 'rgba(255,255,255,0.45)';
        g.beginPath();
        g.moveTo(xOf(prev.t), clamp(yOf(prev.m), top, bottom));
        g.lineTo(xOf(p.t), clamp(yOf(p.m), top, bottom));
        g.stroke();
      }
      prev = p;
    }

    // now line + current pitch
    g.strokeStyle = 'rgba(255,255,255,0.35)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(nowX + 0.5, top); g.lineTo(nowX + 0.5, bottom); g.stroke();
    if (lane.current && lane.current.midi != null) {
      const cx = xOf(tj), cy = clamp(yOf(lane.current.midi), top + 6, bottom - 6);
      g.beginPath(); g.arc(cx, cy, 7, 0, Math.PI * 2);
      g.fillStyle = lane.current.hit ? color : '#fff';
      g.shadowColor = color; g.shadowBlur = lane.current.hit ? 16 : 0;
      g.fill(); g.shadowBlur = 0;
    }

    // lyrics
    g.font = '600 15px system-ui, sans-serif'; g.textBaseline = 'middle'; g.textAlign = 'left';
    let lastEnd = -1e9;
    for (const n of notes) {
      if (!n.lyric || n.t1 < tL - 2 || n.t0 > tR) continue;
      let lx = Math.max(xOf(n.t0), lastEnd + 6);
      const wTxt = g.measureText(n.lyric).width;
      const active = n.t0 <= tj && tj < n.t1;
      g.fillStyle = active ? color : n.t1 <= tj ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.85)';
      g.fillText(n.lyric, lx, bottom + lyr / 2);
      lastEnd = lx + wTxt;
    }

    // header
    g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(x, y, w, head);
    g.fillStyle = color; g.fillRect(x, y, 5, head);
    g.textBaseline = 'middle'; g.textAlign = 'left';
    g.font = '700 15px system-ui, sans-serif'; g.fillStyle = '#fff';
    g.fillText(lane.player.name, x + 14, y + head / 2);
    const nw = g.measureText(lane.player.name).width;
    g.font = '13px system-ui, sans-serif'; g.fillStyle = 'rgba(255,255,255,0.6)';
    g.fillText(`${lane.track.name}${lane.error ? '  ·  ⚠ ' + lane.error : ''}`, x + 24 + nw, y + head / 2);
    if (!lane.listen) {
      g.textAlign = 'right'; g.font = '700 17px system-ui, sans-serif'; g.fillStyle = '#fff';
      g.fillText(String(lane.score).padStart(4, ' '), x + w - 12, y + head / 2);
      // mic level
      const lv = levelOf(lane.level);
      g.fillStyle = 'rgba(255,255,255,0.15)'; g.fillRect(x + w - 150, y + head / 2 - 3, 60, 6);
      g.fillStyle = color; g.fillRect(x + w - 150, y + head / 2 - 3, 60 * lv, 6);
    }

    // feedback popups
    const nowMs = performance.now();
    lane.feedback = (lane.feedback || []).filter(f => nowMs - f.at < 1400);
    for (const f of lane.feedback) {
      const k = (nowMs - f.at) / 1400;
      g.globalAlpha = 1 - k;
      g.font = '800 26px system-ui, sans-serif'; g.textAlign = 'center';
      g.fillStyle = f.col;
      g.fillText(f.txt, nowX, top + 26 - k * 20);
      g.globalAlpha = 1;
    }
  }
}

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
