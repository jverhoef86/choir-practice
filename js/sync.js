// Lines the notes up with a recording, so the notes follow the recording's tempo (including slow-downs).
// Both are turned into "chroma" (how much of each of the 12 notes sounds, ~11 times a second) and
// matched with dynamic time warping. Runs entirely in the browser.
import { makeClock } from './parsers.js';

export const SYNC_VERSION = 2;
const SR = 11025, N = 4096, HOP = 1024, FT = HOP / SR; // ~93 ms per frame

export function syncKey(rec, readerVersion) {
  const a = rec.files?.audio, s = rec.files?.score;
  if (!a || !s) return null;
  return [SYNC_VERSION, readerVersion, s.name, s.blob?.size, a.name, a.blob?.size].join('|');
}

// Clock (beats <-> seconds in the recording) from sync points [[beat, sec], ...].
export function syncClock(points) {
  const P = points, n = P.length;
  const seg = (key, v) => { let lo = 0, hi = n - 2; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (P[m][key] <= v) lo = m; else hi = m - 1; } return lo; };
  const B = 0, S = 1;
  return {
    toSec: b => { const i = seg(B, b), [b0, s0] = P[i], [b1, s1] = P[i + 1]; return s0 + (b - b0) * (s1 - s0) / (b1 - b0); },
    toBeat: s => { const i = seg(S, s), [b0, s0] = P[i], [b1, s1] = P[i + 1]; return b0 + (s - s0) * (b1 - b0) / (s1 - s0); },
  };
}

async function decode(blob) {
  const ctx = new OfflineAudioContext(1, SR, SR); // decodes and resamples to 11 kHz
  const ab = await ctx.decodeAudioData(await blob.arrayBuffer());
  const n = ab.length, x = new Float32Array(n), C = ab.numberOfChannels;
  for (let c = 0; c < C; c++) { const d = ab.getChannelData(c); for (let i = 0; i < n; i++) x[i] += d[i] / C; }
  return x;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a), h = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < h; k++) {
        const p = i + k, q = p + h;
        const tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

// Log-compress and scale every frame to unit length; near-silent frames become "neutral".
function finish(raw, frames, energy) {
  const sorted = Array.from(energy).sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.9)] || 1;
  const out = new Float32Array(frames * 12);
  for (let f = 0; f < frames; f++) {
    const v = out.subarray(f * 12, f * 12 + 12);
    if (energy[f] < loud * 0.02) { v.fill(1 / Math.sqrt(12)); continue; }
    let mx = 0;
    for (let k = 0; k < 12; k++) mx = Math.max(mx, raw[f * 12 + k]);
    let s = 0;
    for (let k = 0; k < 12; k++) { v[k] = Math.log1p(20 * raw[f * 12 + k] / mx); s += v[k] * v[k]; }
    s = Math.sqrt(s) || 1;
    for (let k = 0; k < 12; k++) v[k] /= s;
  }
  return out;
}

function audioChroma(x) {
  const frames = Math.max(1, Math.floor((x.length - N) / HOP) + 1);
  const raw = new Float32Array(frames * 12), energy = new Float32Array(frames);
  const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const pc = new Int8Array(N / 2).fill(-1);
  for (let k = 1; k < N / 2; k++) {
    const f = k * SR / N;
    if (f >= 60 && f <= 2000) pc[k] = ((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12;
  }
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    const o = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = (x[o + i] || 0) * win[i]; im[i] = 0; }
    fft(re, im);
    let e = 0;
    for (let k = 1; k < N / 2; k++) {
      if (pc[k] < 0) continue;
      const m = re[k] * re[k] + im[k] * im[k];
      raw[f * 12 + pc[k]] += Math.sqrt(m);
      e += m;
    }
    energy[f] = e;
  }
  return { chroma: finish(raw, frames, energy), energy, frames };
}

// The score as chroma, sampled every `dt` seconds of the score's own tempo.
function scoreChroma(song, clock, dt, frames) {
  const raw = new Float32Array(frames * 12), energy = new Float32Array(frames);
  const add = (f, k, w) => { raw[f * 12 + (((k % 12) + 12) % 12)] += w; energy[f] += w; };
  for (const tr of song.tracks) {
    for (const n of tr.notes) {
      const a = clock.toSec(n.start) / dt, b = clock.toSec(n.end) / dt;
      for (let f = Math.max(0, Math.floor(a)); f < Math.min(frames, Math.ceil(b)); f++) {
        const w = Math.min(b, f + 1) - Math.max(a, f);
        const fade = 1 / (1 + 0.15 * (f - a)); // a held note fades a little, like a real one
        add(f, n.midi, w * fade); add(f, n.midi + 7, 0.35 * w * fade); add(f, n.midi + 4, 0.15 * w * fade);
      }
    }
  }
  return finish(raw, frames, energy);
}

// Open-begin, open-end DTW (the recording may have an intro or an ending the notes don't have).
// Steps (1,1), (2,1), (1,2): the local tempo stays within half to double of the overall tempo.
function dtw(S, n, R, m, shift) {
  const cost = (i, j) => {
    let d = 0;
    for (let k = 0; k < 12; k++) d += S[i * 12 + ((k + shift) % 12)] * R[j * 12 + k];
    return 1 - d;
  };
  const dir = new Uint8Array(n * m); // 1 = diag, 2 = (2,1), 3 = (1,2)
  let D2 = new Float64Array(m).fill(Infinity), D1 = new Float64Array(m), D0 = new Float64Array(m);
  let T2 = new Float64Array(m), T1 = new Float64Array(m), T0 = new Float64Array(m); // total step weights
  for (let j = 0; j < m; j++) { D1[j] = 2 * cost(0, j); T1[j] = 2; }
  let prevC = new Float64Array(m); // cost(i-1, j)
  for (let j = 0; j < m; j++) prevC[j] = D1[j] / 2;
  for (let i = 1; i < n; i++) {
    const curC = new Float64Array(m);
    for (let j = 0; j < m; j++) curC[j] = cost(i, j);
    D0[0] = Infinity; T0[0] = 1;
    for (let j = 1; j < m; j++) {
      const c = curC[j];
      // average cost so far decides, so long and short paths compare fairly
      let best = Infinity, bd = 0, bt = 0, bv = Infinity;
      const tryStep = (v, t, d) => { const avg = v / t; if (avg < best) { best = avg; bd = d; bt = t; bv = v; } };
      if (D1[j - 1] < Infinity) tryStep(D1[j - 1] + 2 * c, T1[j - 1] + 2, 1);
      if (i >= 2 && D2[j - 1] < Infinity) tryStep(D2[j - 1] + prevC[j] + 2 * c, T2[j - 1] + 3, 2);
      if (j >= 2 && D1[j - 2] < Infinity) tryStep(D1[j - 2] + curC[j - 1] + 2 * c, T1[j - 2] + 3, 3);
      D0[j] = bv; T0[j] = bt || 1; dir[i * m + j] = bd;
    }
    [D2, D1, D0] = [D1, D0, D2];
    [T2, T1, T0] = [T1, T0, T2];
    prevC = curC;
  }
  let end = -1, best = Infinity;
  for (let j = 0; j < m; j++) { const a = D1[j] / T1[j]; if (a < best) { best = a; end = j; } }
  // walk back: the recording frame for every score frame
  const rj = new Float64Array(n);
  let i = n - 1, j = end;
  while (i >= 0 && j >= 0) {
    rj[i] = j;
    if (i === 0) break;
    const d = dir[i * m + j];
    if (d === 1) { i--; j--; }
    else if (d === 2) { rj[i - 1] = j; i -= 2; j--; }
    else if (d === 3) { i--; j -= 2; }
    else break;
  }
  return { rj, avg: best };
}

export async function analyseRecording(audioBlob) { return audioChroma(await decode(audioBlob)); }

// Sync a notes file to a recording. With repeats in the score, both ways of reading it are tried
// (scans often misread repeat signs) and the one that matches the recording better wins.
// Returns { points: [[beat, sec], ...], repeats, quality: 0..1, cost, shift, ratio }.
export async function syncSong(parse, audioBlob) {
  const A = await analyseRecording(audioBlob);
  const song = await parse(true);
  let best = { ...align(song, A), repeats: true };
  if (song.hasRepeats) {
    for (const rep of [false, 'first']) {
      const alt = await parse(rep);
      if (rep === 'first' && JSON.stringify(alt.measures) === JSON.stringify(song.measures)) continue;
      const r = { ...align(alt, A), repeats: rep };
      if (r.cost < best.cost) best = r;
    }
  }
  return best;
}

export async function syncToRecording(song, audioBlob) { return align(song, await analyseRecording(audioBlob)); }

function align(song, A) {
  const m = A.frames;
  const clock = makeClock(song, 0);
  const scoreDur = clock.toSec(song.endBeat);
  if (!(scoreDur > 0) || m < 20) throw new Error('recording or notes too short');
  // overall tempo: the part of the recording that has sound vs. the length of the notes
  const sorted = Array.from(A.energy).sort((a, b) => a - b), thr = (sorted[Math.floor(m * 0.9)] || 1) * 0.02;
  let first = 0, last = m - 1;
  while (first < m - 1 && A.energy[first] < thr) first++;
  while (last > first && A.energy[last] < thr) last--;
  const ratio = Math.min(3, Math.max(1 / 3, ((last - first + 1) * FT) / scoreDur));
  const dt = FT / ratio;
  let n = Math.max(10, Math.round(scoreDur / dt));
  let R = A.chroma, Rm = m, scale = 1;
  // keep the work bounded for very long pieces
  while (n * Rm > 3.2e7) {
    const half = Math.floor(Rm / 2), R2 = new Float32Array(half * 12);
    for (let f = 0; f < half; f++) {
      let s = 0;
      for (let k = 0; k < 12; k++) { R2[f * 12 + k] = R[2 * f * 12 + k] + R[(2 * f + 1) * 12 + k]; s += R2[f * 12 + k] ** 2; }
      s = Math.sqrt(s) || 1;
      for (let k = 0; k < 12; k++) R2[f * 12 + k] /= s;
    }
    R = R2; Rm = half; scale *= 2; n = Math.max(10, Math.round(n / 2));
  }
  const sdt = scoreDur / n;
  const S = scoreChroma(song, clock, sdt, n);
  // the recording may be in another key: try the best-matching transpositions
  const mean = (C, len) => { const v = new Float64Array(12); for (let f = 0; f < len; f++) for (let k = 0; k < 12; k++) v[k] += C[f * 12 + k]; return v; };
  const ms = mean(S, n), mr = mean(R, Rm);
  const corr = Array.from({ length: 12 }, (_, sh) => { let d = 0; for (let k = 0; k < 12; k++) d += ms[(k + sh) % 12] * mr[k]; return [d, sh]; }).sort((a, b) => b[0] - a[0]);
  const shifts = [...new Set([0, corr[0][1]])];
  let res = null;
  for (const sh of shifts) {
    const r = dtw(S, n, R, Rm, sh);
    if (!res || r.avg < res.avg) res = { ...r, shift: (12 - sh) % 12 };
  }
  // recording time of score time t (seconds at the score's tempo); frame centres
  const recAt = t => {
    const f = t / sdt - 0.5, i = Math.max(0, Math.min(n - 1, Math.floor(f))), k = Math.min(n - 1, i + 1), w = Math.max(0, Math.min(1, f - i));
    return ((res.rj[i] * (1 - w) + res.rj[k] * w) * scale) * FT + N / 2 / SR;
  };
  // Where the recording is at every beat (and half beat) of the notes, then a steady-tempo fit through it.
  const bars = [...song.measures.map(mm => mm.beat), song.endBeat].filter((b, i, a) => i === 0 || b > a[i - 1] + 1e-6);
  const sounding = beat => song.tracks.some(tr => tr.notes.some(nn => nn.start <= beat + 1e-6 && nn.end > beat + 1e-6));
  const lastOnset = Math.max(...song.tracks.flatMap(tr => tr.notes.map(nn => nn.start)));
  const data = []; // per bar: [[beat, sec, weight], ...]
  for (let k = 0; k + 1 < bars.length; k++) {
    const pts = [];
    for (let b = bars[k]; b < bars[k + 1] - 1e-6; b += 0.5) {
      // rests and the fading last note say little about where the recording is
      const w = (b > lastOnset + 1e-6 ? 0.2 : 1) * (sounding(b) ? 1 : 0.3);
      pts.push([b, recAt(clock.toSec(b)), w]);
    }
    data.push(pts);
  }
  const fit = steadyFit(data, bars);
  const points = fit.points.map(([b, s]) => [b, +s.toFixed(3)]);
  // How much of it is believable: beats close to the steady fit, in stretches at a sensible tempo
  // (a misread score or a recording that does something else gives wild jumps and tempos).
  return { points, quality: fit.quality, cost: +res.avg.toFixed(3), shift: res.shift, ratio: +ratio.toFixed(3), tempos: fit.tempos };
}

// Fits "the tempo stays the same for a while, then changes" through noisy positions.
// data[k] = the [beat, sec, weight] points of bar k; bars[k] = the beat bar k starts on.
// Tempo may only change on a bar line, and each change has to earn its place (fewer = steadier).
export function steadyFit(data, bars) {
  const K = data.length;
  const flat = data.flat();
  const N = flat.length;
  const off = [0]; for (const d of data) off.push(off[off.length - 1] + d.length);
  const w0 = flat.map(p => p[2]);
  let w = w0.slice();
  // noise level: how much positions wobble around a line through their neighbours
  const loc = [];
  for (let i = 4; i < N - 4; i++) {
    const a = flat[i - 4], b = flat[i + 4], p = flat[i];
    loc.push(Math.abs(p[1] - (a[1] + (b[1] - a[1]) * (p[0] - a[0]) / (b[0] - a[0] || 1))));
  }
  loc.sort((x, y) => x - y);
  let sigma = Math.max(0.04, 1.4826 * (loc[loc.length >> 1] || 0.05));
  const minBars = Math.min(2, K);
  let knots = [0, K], vals = null;
  for (let iter = 0; iter < 4; iter++) {
    // weighted prefix sums, so the error of any run of bars costs O(1)
    const P = Array.from({ length: 6 }, () => new Float64Array(N + 1));
    for (let i = 0; i < N; i++) {
      const [x, y] = flat[i], ww = w[i];
      const add = [ww, ww * x, ww * y, ww * x * x, ww * x * y, ww * y * y];
      for (let q = 0; q < 6; q++) P[q][i + 1] = P[q][i] + add[q];
    }
    const sse = (ka, kb) => { // bars ka .. kb-1
      const i = off[ka], j = off[kb];
      const [W, Sx, Sy, Sxx, Sxy, Syy] = P.map(a => a[j] - a[i]);
      if (W <= 1e-9) return 0;
      const vx = Sxx - Sx * Sx / W, cv = Sxy - Sx * Sy / W, vy = Syy - Sy * Sy / W;
      return Math.max(0, vx > 1e-9 ? vy - cv * cv / vx : vy);
    };
    const lambda = 8 * Math.log(Math.max(N, 3)) * sigma * sigma;
    const F = new Float64Array(K + 1).fill(Infinity), from = new Int32Array(K + 1);
    F[0] = 0;
    for (let kb = minBars; kb <= K; kb++) {
      for (let ka = 0; ka <= kb - minBars; ka++) {
        if (F[ka] === Infinity) continue;
        if (ka > 0 && ka < minBars) continue;
        const v = F[ka] + sse(ka, kb) + lambda;
        if (v < F[kb]) { F[kb] = v; from[kb] = ka; }
      }
    }
    knots = [K];
    for (let kb = K; kb > 0;) { kb = from[kb]; knots.unshift(kb); }
    vals = continuousFit(flat, w, knots.map(k => bars[k]));
    // points far from the fit (the alignment got lost there for a moment) count for less
    const res = flat.map(([x, y]) => y - evalKnots(knots.map(k => bars[k]), vals, x));
    const ar = res.map(Math.abs).sort((a, b) => a - b);
    sigma = Math.max(0.04, 1.4826 * (ar[ar.length >> 1] || 0.05));
    w = w0.map((ww, i) => ww * Math.min(1, 2.5 * sigma / (Math.abs(res[i]) || 1e-9)));
  }
  // A quick speed-up followed by a slow-down (or the other way round) that lands back on the same
  // tempo is the matching losing its way for a few bars (often a misread bar), not the singers:
  // keep the tempo steady through it.
  const tempoOf = (ka, kb2) => (bars[knots[kb2]] - bars[knots[ka]]) / Math.max(1e-6, vals[kb2] - vals[ka]);
  for (let changed = true; changed;) {
    changed = false;
    for (let len = 4; len >= 2 && !changed; len--) {
      for (let i = 0; i + len < knots.length && !changed; i++) {
        const j = i + len; // segments i .. j-1, knots i .. j
        if (knots[j] - knots[i] > 12) continue;
        const run = tempoOf(i, j);
        const nb = [];
        if (i > 0) nb.push(tempoOf(i - 1, i));
        if (j < knots.length - 1) nb.push(tempoOf(j, j + 1));
        if (!nb.length || nb.some(t => Math.abs(Math.log(t / run)) > Math.log(1.12))) continue;
        // it has to rush AND drag (a real slow-down, like a held note, only goes one way)
        let fast = false, slow = false;
        for (let s = i; s < j; s++) {
          const r = Math.log(tempoOf(s, s + 1) / run);
          if (r > Math.log(1.15)) fast = true;
          if (r < -Math.log(1.15)) slow = true;
        }
        if (!fast || !slow) continue;
        knots.splice(i + 1, len - 1);
        vals = continuousFit(flat, w, knots.map(k => bars[k]));
        changed = true;
      }
    }
  }
  const kb = knots.map(k => bars[k]);
  const points = kb.map((b, i) => [b, vals[i]]);
  // Songs slow down at the end, they don't rush: a fast last stretch is the final chord fading out
  // (it's hard to tell where it ends), so carry on at the tempo before it.
  const L = points.length - 1;
  if (L >= 2) {
    const spb = (i) => (points[i][1] - points[i - 1][1]) / (points[i][0] - points[i - 1][0]);
    if (spb(L) < spb(L - 1) / 1.1) points[L][1] = points[L - 1][1] + spb(L - 1) * (points[L][0] - points[L - 1][0]);
  }
  // keep it moving forward
  for (let i = 1; i < points.length; i++) points[i][1] = Math.max(points[i][1], points[i - 1][1] + 0.05 * (points[i][0] - points[i - 1][0]));
  const tempos = [];
  for (let i = 1; i < points.length; i++) tempos.push([points[i - 1][0], 60 * (points[i][0] - points[i - 1][0]) / (points[i][1] - points[i - 1][1])]);
  // believable: close to the fit, in a stretch whose tempo is near the song's usual one
  const byBeats = tempos.map(([b], i) => [tempos[i][1], points[i + 1][0] - b]).sort((a, b) => a[0] - b[0]);
  let half = byBeats.reduce((a, t) => a + t[1], 0) / 2, med = byBeats[0]?.[1] ? byBeats[0][0] : 0;
  for (const [t, len] of byBeats) { med = t; half -= len; if (half <= 0) break; }
  let good = 0, tot = 0;
  for (let i = 0; i < N; i++) {
    const [x, y, ww] = flat[i];
    if (ww < 0.5) continue;
    const seg = Math.max(0, Math.min(tempos.length - 1, kb.findIndex(b => b > x) - 1));
    const t = tempos[seg]?.[1] || med;
    tot++;
    if (Math.abs(y - evalKnots(kb, vals, x)) < Math.max(0.25, 2 * sigma) && t > med / 1.35 && t < med * 1.35) good++;
  }
  return { points, tempos: tempos.map(([b, t]) => [b, Math.round(t)]), quality: tot ? +(good / tot).toFixed(2) : 0 };
}

function evalKnots(kx, v, x) {
  let i = 0;
  while (i < kx.length - 2 && x >= kx[i + 1]) i++;
  return v[i] + (v[i + 1] - v[i]) * (x - kx[i]) / (kx[i + 1] - kx[i]);
}

// Least-squares line through the points that bends only at the knots (tridiagonal system).
function continuousFit(flat, w, kx) {
  const m = kx.length, a = new Float64Array(m), d = new Float64Array(m), c = new Float64Array(m), r = new Float64Array(m);
  for (let i = 0; i < flat.length; i++) {
    const [x, y] = flat[i], ww = w[i];
    let k = 0;
    while (k < m - 2 && x >= kx[k + 1]) k++;
    const t = Math.max(0, Math.min(1, (x - kx[k]) / (kx[k + 1] - kx[k]))), p = 1 - t;
    d[k] += ww * p * p; d[k + 1] += ww * t * t; c[k] += ww * p * t; r[k] += ww * p * y; r[k + 1] += ww * t * y;
  }
  for (let k = 0; k < m; k++) d[k] += 1e-6;
  for (let k = 1; k < m; k++) a[k] = c[k - 1];
  // Thomas algorithm
  const cp = new Float64Array(m), rp = new Float64Array(m);
  cp[0] = c[0] / d[0]; rp[0] = r[0] / d[0];
  for (let k = 1; k < m; k++) { const den = d[k] - a[k] * cp[k - 1]; cp[k] = c[k] / den; rp[k] = (r[k] - a[k] * rp[k - 1]) / den; }
  const v = new Float64Array(m);
  v[m - 1] = rp[m - 1];
  for (let k = m - 2; k >= 0; k--) v[k] = rp[k] - cp[k] * v[k + 1];
  return Array.from(v);
}
