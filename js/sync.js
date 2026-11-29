// Lines the notes up with a recording, so the notes follow the recording's tempo (including slow-downs).
// Both are turned into "chroma" (how much of each of the 12 notes sounds, ~11 times a second) and
// matched with dynamic time warping. Runs entirely in the browser.
import { makeClock } from './parsers.js';

export const SYNC_VERSION = 1;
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
  // one point per bar, smoothed a little, always moving forward
  const beats = [...song.measures.map(mm => mm.beat), song.endBeat].filter((b, i, a) => i === 0 || b > a[i - 1] + 1e-6);
  const raw = beats.map(b => recAt(clock.toSec(b)));
  // the end of the last note is vague in a recording (it fades out): continue the tempo of the bar before
  const L = raw.length - 1;
  if (L >= 2) {
    const k = (raw[L - 1] - raw[L - 2]) / (clock.toSec(beats[L - 1]) - clock.toSec(beats[L - 2]));
    raw[L] = raw[L - 1] + k * (clock.toSec(beats[L]) - clock.toSec(beats[L - 1]));
  }
  const sm = raw.map((v, i) => (i === 0 || i === raw.length - 1) ? v : (raw[i - 1] + 2 * v + raw[i + 1]) / 4);
  const points = [];
  for (let i = 0; i < beats.length; i++) {
    let s = sm[i];
    if (points.length) {
      const [pb, ps] = points[points.length - 1];
      const nominal = clock.toSec(beats[i]) - clock.toSec(pb);
      s = Math.max(s, ps + nominal / ratio * 0.3);
    }
    points.push([beats[i], +s.toFixed(3)]);
  }
  // How much of it is believable: bars whose tempo stays near the song's usual tempo
  // (a misread score or a recording that does something else gives wildly changing tempos).
  const bpm = [];
  for (let i = 1; i < points.length; i++) bpm.push((points[i][0] - points[i - 1][0]) / Math.max(1e-3, points[i][1] - points[i - 1][1]));
  const med = [...bpm].sort((a, b) => a - b)[bpm.length >> 1] || 1;
  const quality = bpm.length ? bpm.filter(v => v > med / 1.5 && v < med * 1.5).length / bpm.length : 0;
  return { points, quality: +quality.toFixed(2), cost: +res.avg.toFixed(3), shift: res.shift, ratio: +ratio.toFixed(3) };
}
