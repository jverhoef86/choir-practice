// Score parsers: MusicXML (.musicxml/.xml), compressed MusicXML (.mxl) and Standard MIDI files.
// Every parser returns the same song model:
// { title, tracks:[{name, notes:[{start,end,midi,lyric,line}], range:[lo,hi], lines}], measures:[{number, beat}],
//   tempos:[{beat,bpm}], timeSigs:[{beat,num,den}], endBeat }
// All positions are in quarter-note beats; makeClock() converts them to seconds.
import { unzip } from './zip.js';

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export function midiName(m) {
  m = Math.round(m);
  return NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

export async function parseScoreFile(name, buffer) {
  const lower = (name || '').toLowerCase();
  const b = new Uint8Array(buffer);
  const isMidi = b[0] === 0x4d && b[1] === 0x54 && b[2] === 0x68 && b[3] === 0x64; // MThd
  if (isMidi || lower.endsWith('.mid') || lower.endsWith('.midi')) return parseMIDI(buffer);
  if (lower.endsWith('.mxl') || (b[0] === 0x50 && b[1] === 0x4b)) {
    const files = await unzip(buffer);
    let path = null;
    const container = files['META-INF/container.xml'];
    if (container) {
      const doc = new DOMParser().parseFromString(decodeText(container), 'application/xml');
      const rf = doc.getElementsByTagName('rootfile')[0];
      path = rf && rf.getAttribute('full-path');
    }
    if (!path || !files[path]) path = Object.keys(files).find(p => !p.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(p));
    if (!path) throw new Error('No MusicXML found inside the .mxl file');
    return parseMusicXML(decodeText(files[path]));
  }
  return parseMusicXML(decodeText(b));
}

function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

// ---------------------------------------------------------------- MusicXML
const child = (el, name) => { if (!el) return null; for (const c of el.children) if (c.nodeName === name) return c; return null; };
const children = (el, name) => el ? [...el.children].filter(c => c.nodeName === name) : [];
const text = el => (el && el.textContent || '').trim();

export function parseMusicXML(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('The file is not valid XML');
  const root = doc.documentElement;
  if (root.nodeName === 'score-timewise') throw new Error('Timewise MusicXML is not supported — please export as (partwise) MusicXML');
  if (root.nodeName !== 'score-partwise') throw new Error('This is not a MusicXML score');

  const title = text(child(child(root, 'work'), 'work-title')) || text(child(root, 'movement-title')) || '';
  const partNames = {};
  for (const sp of root.getElementsByTagName('score-part')) {
    partNames[sp.getAttribute('id')] = text(child(sp, 'part-name')) || text(child(sp, 'part-abbreviation')) || sp.getAttribute('id');
  }

  const tempos = [], measures = [], timeSigs = [], tracks = [];
  let partIndex = 0;
  for (const part of children(root, 'part')) {
    const pname = partNames[part.getAttribute('id')] || `Part ${partIndex + 1}`;
    let divisions = 1, pos = 0, transpose = 0, hasTranspose = false, clefOctave = 0, lastStart = 0;
    const voices = new Map();
    const openTies = {};
    let mIndex = 0;

    for (const measure of children(part, 'measure')) {
      const mStart = pos;
      let maxPos = pos;
      if (partIndex === 0) measures.push({ number: measure.getAttribute('number') || String(mIndex + 1), beat: mStart });
      mIndex++;
      for (const el of measure.children) {
        switch (el.nodeName) {
          case 'attributes': {
            const d = child(el, 'divisions');
            if (d) divisions = parseFloat(text(d)) || 1;
            const tr = child(el, 'transpose');
            if (tr) {
              hasTranspose = true;
              transpose = (parseInt(text(child(tr, 'chromatic'))) || 0) + 12 * (parseInt(text(child(tr, 'octave-change'))) || 0);
            }
            for (const clef of children(el, 'clef')) {
              const oc = child(clef, 'clef-octave-change');
              if (oc && (clef.getAttribute('number') || '1') === '1') clefOctave = parseInt(text(oc)) || 0;
            }
            const time = child(el, 'time');
            if (time && partIndex === 0) {
              const num = parseInt(text(child(time, 'beats'))) || 4;
              const den = parseInt(text(child(time, 'beat-type'))) || 4;
              timeSigs.push({ beat: pos, num, den });
            }
            break;
          }
          case 'direction': {
            const snd = child(el, 'sound');
            if (snd && snd.getAttribute('tempo')) { tempos.push({ beat: pos, bpm: parseFloat(snd.getAttribute('tempo')) }); break; }
            const met = el.getElementsByTagName('metronome')[0];
            if (met) {
              const pm = parseFloat(text(child(met, 'per-minute')));
              const unit = { whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25 }[text(child(met, 'beat-unit'))] || 1;
              const dot = child(met, 'beat-unit-dot') ? 1.5 : 1;
              if (pm > 0) tempos.push({ beat: pos, bpm: pm * unit * dot });
            }
            break;
          }
          case 'sound':
            if (el.getAttribute('tempo')) tempos.push({ beat: pos, bpm: parseFloat(el.getAttribute('tempo')) });
            break;
          case 'backup':
            pos -= (parseFloat(text(child(el, 'duration'))) || 0) / divisions;
            break;
          case 'forward':
            pos += (parseFloat(text(child(el, 'duration'))) || 0) / divisions;
            maxPos = Math.max(maxPos, pos);
            break;
          case 'note': {
            if (child(el, 'grace') || child(el, 'cue')) break;
            const isChord = !!child(el, 'chord');
            const dur = (parseFloat(text(child(el, 'duration'))) || 0) / divisions;
            if (!isChord) { lastStart = pos; pos += dur; maxPos = Math.max(maxPos, pos); }
            const start = lastStart;
            if (child(el, 'rest')) break;
            const pitch = child(el, 'pitch');
            if (!pitch) break;
            const voice = text(child(el, 'voice')) || '1';
            const staff = text(child(el, 'staff')) || '1';
            const key = staff.padStart(2, '0') + '|' + voice.padStart(2, '0');
            let midi = (parseInt(text(child(pitch, 'octave'))) + 1) * 12 + STEP[text(child(pitch, 'step'))] + (parseFloat(text(child(pitch, 'alter'))) || 0);
            if (hasTranspose) midi += transpose;
            midi = Math.round(midi);
            if (!Number.isFinite(midi)) break;
            const tieTypes = children(el, 'tie').map(t => t.getAttribute('type'));
            const notations = child(el, 'notations');
            children(notations, 'tied').forEach(t => tieTypes.push(t.getAttribute('type')));
            const tieStop = tieTypes.includes('stop'), tieStart = tieTypes.includes('start');
            let lyric = '';
            const ly = child(el, 'lyric');
            if (ly) {
              lyric = children(ly, 'text').map(text).join(' ').normalize('NFKC'); // OCR can return ligatures such as "ﬂ"
              const syl = text(child(ly, 'syllabic'));
              if (lyric && (syl === 'begin' || syl === 'middle')) lyric += '-';
            }
            if (!voices.has(key)) voices.set(key, { staff, voice, notes: [], clefOctave });
            const v = voices.get(key);
            v.clefOctave = clefOctave;
            const list = v.notes;
            if (isChord) { // divisi / chord: keep the highest note
              const prev = list[list.length - 1];
              if (prev && Math.abs(prev.start - start) < 1e-6 && midi > prev.midi) prev.midi = midi;
              break;
            }
            const open = openTies[key];
            if (tieStop && open && open.midi === midi) {
              open.end = start + dur;
              if (!tieStart) delete openTies[key];
              if (lyric && !open.lyric) open.lyric = lyric;
              break;
            }
            const n = { start, end: start + dur, midi, lyric };
            list.push(n);
            if (tieStart) openTies[key] = n; else delete openTies[key];
            break;
          }
        }
      }
      pos = Math.max(pos, maxPos);
    }

    const keys = [...voices.keys()].filter(k => voices.get(k).notes.length).sort();
    const staves = new Set(keys.map(k => k.split('|')[0]));
    const satbGuess = keys.length === 4 && staves.size === 2 ? ['Soprano', 'Alto', 'Tenor', 'Bass'] : null;
    keys.forEach((k, i) => {
      const v = voices.get(k);
      let name = pname;
      if (keys.length > 1) {
        if (satbGuess) name = `${satbGuess[i]} (${pname})`;
        else if (keys.length === 2 && staves.size === 1) name = `${pname} – ${i === 0 ? 'upper' : 'lower'}`;
        else name = `${pname} – ${staves.size > 1 ? `staff ${+v.staff}, ` : ''}voice ${+v.voice}`;
      }
      let notes = monophonize(v.notes);
      // Some exporters write tenor parts at written pitch with only an octave clef: fix if it looks too high.
      if (v.clefOctave && /ten|^t\b/i.test(name)) {
        const med = median(notes.map(n => n.midi));
        if (med > 64) notes.forEach(n => n.midi += 12 * v.clefOctave);
      }
      tracks.push({ name, notes });
    });
    partIndex++;
  }
  return buildSong({ title, tracks, measures, tempos, timeSigs });
}

// ---------------------------------------------------------------- MIDI
export function parseMIDI(buffer) {
  const dv = new DataView(buffer);
  const u8 = new Uint8Array(buffer);
  const str = (o, n) => String.fromCharCode(...u8.subarray(o, o + n));
  if (str(0, 4) !== 'MThd') throw new Error('Not a MIDI file');
  const hlen = dv.getUint32(4);
  const ntrks = dv.getUint16(10);
  const division = dv.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported');
  let p = 8 + hlen;
  const tempos = [], timeSigs = [], tracks = [];
  let maxTick = 0, title = '';
  const latin = new TextDecoder('latin1');
  const dec = d => { try { return new TextDecoder('utf-8', { fatal: true }).decode(d); } catch { return latin.decode(d); } };

  for (let t = 0; t < ntrks && p + 8 <= u8.length; t++) {
    if (str(p, 4) !== 'MTrk') break;
    const len = dv.getUint32(p + 4);
    let q = p + 8;
    const end = Math.min(u8.length, q + len);
    p = q + len;
    let tick = 0, status = 0, name = '';
    const on = {}, byCh = {}, lyrics = [];
    const readVar = () => { let v = 0, b; do { b = u8[q++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80 && q < end); return v; };
    while (q < end) {
      tick += readVar();
      const b = u8[q];
      if (b === 0xff) {
        q++;
        const type = u8[q++];
        const l = readVar();
        const data = u8.subarray(q, q + l);
        q += l;
        if (type === 0x51 && l >= 3) tempos.push({ beat: tick / division, bpm: 60e6 / ((data[0] << 16) | (data[1] << 8) | data[2]) });
        else if (type === 0x58 && l >= 2) timeSigs.push({ beat: tick / division, num: data[0], den: 2 ** data[1] });
        else if (type === 0x03 && !name) name = dec(data).trim();
        else if (type === 0x05) lyrics.push({ tick, text: dec(data) });
        else if (type === 0x2f) break;
        continue;
      }
      if (b === 0xf0 || b === 0xf7) { q++; q += readVar(); continue; }
      if (b & 0x80) { status = b; q++; }
      else if (!status) break;
      const type = status & 0xf0, ch = status & 0x0f;
      const d1 = u8[q++];
      const d2 = (type === 0xc0 || type === 0xd0) ? 0 : u8[q++];
      if (type === 0x90 && d2 > 0) (on[ch * 128 + d1] ||= []).push(tick);
      else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
        const s = on[ch * 128 + d1];
        if (s && s.length) (byCh[ch] ||= []).push({ start: s.shift() / division, end: tick / division, midi: d1, lyric: '' });
      }
      maxTick = Math.max(maxTick, tick);
    }
    if (t === 0 && name && !Object.keys(byCh).length) title = name;
    const chans = Object.keys(byCh).map(Number).filter(c => c !== 9);
    for (const ch of chans) {
      const notes = monophonize(byCh[ch]);
      for (const ly of lyrics) {
        const txt = ly.text.replace(/[\r\n\/\\]/g, '').trim().normalize('NFKC');
        if (!txt) continue;
        const beat = ly.tick / division;
        const n = notes.find(n => Math.abs(n.start - beat) < 0.05);
        if (n && !n.lyric) n.lyric = txt;
      }
      tracks.push({ name: (name || `Track ${t + 1}`) + (chans.length > 1 ? ` (ch ${ch + 1})` : ''), notes });
    }
  }
  // Measures from time signatures
  const endBeat = maxTick / division;
  const sigs = timeSigs.length ? [...timeSigs].sort((a, b) => a.beat - b.beat) : [{ beat: 0, num: 4, den: 4 }];
  if (sigs[0].beat > 0) sigs.unshift({ beat: 0, num: 4, den: 4 });
  const measures = [];
  let beat = 0, si = 0, n = 1;
  while (beat < endBeat - 1e-6 && measures.length < 5000) {
    while (si + 1 < sigs.length && sigs[si + 1].beat <= beat + 1e-6) si++;
    measures.push({ number: String(n++), beat });
    beat += sigs[si].num * 4 / sigs[si].den;
  }
  if (!tempos.length) tempos.push({ beat: 0, bpm: 120 });
  return buildSong({ title, tracks, measures, tempos, timeSigs: sigs });
}

// ---------------------------------------------------------------- shared helpers
function median(a) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }

// Reduce to a single melodic line: same start → keep highest; overlapping → cut previous.
function monophonize(notes) {
  const s = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  const out = [];
  for (const n of s) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.start - n.start) < 1e-6) continue;
    if (prev && prev.end > n.start) prev.end = n.start;
    out.push({ ...n });
  }
  return out.filter(n => n.end - n.start > 1e-4);
}

// Split a voice into phrases ("lines") at rests / breaths, used for line bonus and feedback.
function splitLines(notes) {
  let line = 0, lineStart = notes.length ? notes[0].start : 0;
  notes.forEach((n, i) => {
    const prev = notes[i - 1];
    if (prev) {
      const gap = n.start - prev.end;
      const punct = /[,.;:!?]\s*$/.test(prev.lyric || '');
      if (gap >= 0.99 || (gap > 0.01 && punct) || n.start - lineStart >= 16) { line++; lineStart = n.start; }
    }
    n.line = line;
  });
  return line + 1;
}

function buildSong({ title, tracks, measures, tempos, timeSigs }) {
  tempos = tempos.filter(t => t.bpm >= 20 && t.bpm <= 300).sort((a, b) => a.beat - b.beat); // scans can produce nonsense tempos
  tempos = tempos.filter((t, i) => i === tempos.length - 1 || tempos[i + 1].beat - t.beat > 1e-6);
  if (!tempos.length) tempos.push({ beat: 0, bpm: 100 });
  if (tempos[0].beat > 0) tempos.unshift({ beat: 0, bpm: tempos[0].bpm });
  if (!timeSigs.length) timeSigs.push({ beat: 0, num: 4, den: 4 });
  tracks = tracks.filter(t => t.notes.length);
  // Scanned scores often have no useful part names: call 4 unnamed voices Soprano/Alto/Tenor/Bass.
  const base = t => t.name.split(' – ')[0].trim();
  const generic = n => /^(p\d+|part\s*\d*|voice\s*\d*|voix|stem|staff\s*\d*|track\s*\d+|instrument\s*\d*|unnamed.*|)$/i.test(n);
  if (tracks.length === 4 && (tracks.every(t => generic(base(t))) || new Set(tracks.map(base)).size === 1)) {
    ['Soprano', 'Alto', 'Tenor', 'Bass'].forEach((n, i) => { tracks[i].name = n; });
  }
  let endBeat = 0;
  for (const t of tracks) {
    t.lines = splitLines(t.notes);
    let lo = 127, hi = 0;
    for (const n of t.notes) { lo = Math.min(lo, n.midi); hi = Math.max(hi, n.midi); endBeat = Math.max(endBeat, n.end); }
    t.range = [lo, hi];
  }
  if (!measures.length) for (let b = 0, i = 1; b < endBeat; b += 4, i++) measures.push({ number: String(i), beat: b });
  // Which measures each voice covers (scans of complex scores split voices into fragments)
  const mAt = beat => { let k = 0; for (let i = 0; i < measures.length; i++) { if (measures[i].beat <= beat + 1e-6) k = i; else break; } return k; };
  for (const t of tracks) t.span = [mAt(t.notes[0].start), mAt(t.notes[t.notes.length - 1].end - 1e-3)];
  return { title, tracks, measures, tempos, timeSigs, endBeat };
}

// Beats <-> seconds, honouring the tempo map (or a constant BPM override).
export function makeClock(song, bpmOverride) {
  if (bpmOverride > 0) {
    const k = 60 / bpmOverride;
    return { toSec: b => b * k, toBeat: s => s / k };
  }
  const segs = [];
  let sec = 0;
  song.tempos.forEach((t, i) => {
    if (i > 0) { const p = segs[i - 1]; sec = p.sec + (t.beat - p.beat) * p.spb; }
    segs.push({ beat: t.beat, sec, spb: 60 / t.bpm });
  });
  const find = (key, v) => { let s = segs[0]; for (const x of segs) { if (x[key] <= v) s = x; else break; } return s; };
  return {
    toSec: b => { const s = find('beat', b); return s.sec + (b - s.beat) * s.spb; },
    toBeat: v => { const s = find('sec', v); return s.beat + (v - s.sec) / s.spb; },
  };
}
