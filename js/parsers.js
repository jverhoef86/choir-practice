// Score parsers: MusicXML (.musicxml/.xml), compressed MusicXML (.mxl) and Standard MIDI files.
// Every parser returns the same song model:
// { title, tracks:[{name, notes:[{start,end,midi,lyric,line}], range:[lo,hi], lines}], measures:[{number, beat}],
//   tempos:[{beat,bpm}], timeSigs:[{beat,num,den}], endBeat }
// All positions are in quarter-note beats; makeClock() converts them to seconds.
import { unzip } from './zip.js';

// Raise when the reader changes how existing files are read (the app then refreshes saved voice lists).
export const READER_VERSION = 10;

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export function midiName(m) {
  m = Math.round(m);
  return NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

// opts.repeats: false = read the measures once, as printed; 'first' = when a 1st-ending bracket is
// marked more than once, the first mark counts (default: the last one).
export async function parseScoreFile(name, buffer, opts = {}) {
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
    return parseMusicXML(decodeText(files[path]), opts);
  }
  return parseMusicXML(decodeText(b), opts);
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
// Part names that say nothing about the voice (scanners also read staff labels such as "1" or "2 i" as names)
const isGenericName = n => /^(p\d+|part\s*\d*|voice\s*\d*|voix|stem|staff\s*\d*|track\s*\d+|instrument\s*\d*|unnamed.*|\d+(\s*\S{1,2})?|)$/i.test((n || '').trim())
  || /[^\p{L}\d\s.&'+-]/u.test(n || ''); // OCR noise such as "an/y)" is not a name either

// Audiveris starts a new part whenever it can't match a system's staves to the previous system,
// so one choir voice comes back as several fragments that each cover only some measures.
// A fragment is "on the page" in a measure when Audiveris gave that measure a width. Stitch the
// fragments back together: in every measure, the n-th part on the page belongs to voice n.
// Order in which the measures are played (indices + time through), or null when there are no repeats.
function playOrder(parts, firstMark = false) {
  const n = Math.min(...parts.map(p => p.measures.length));
  if (!(n > 0)) return null;
  const info = Array.from({ length: n }, () => ({ fwd: false, back: 0, start: null, stop: false }));
  for (const p of parts) {
    for (let i = 0; i < n; i++) {
      for (const bl of children(p.measures[i].el, 'barline')) {
        const r = child(bl, 'repeat'), e = child(bl, 'ending'), I = info[i];
        if (r?.getAttribute('direction') === 'forward') I.fwd = true;
        if (r?.getAttribute('direction') === 'backward') I.back = Math.max(I.back, parseInt(r.getAttribute('times')) || 2);
        if (e) {
          const type = e.getAttribute('type');
          if (type === 'start') I.start = (e.getAttribute('number') || '1').split(/[,\s]+/).map(Number).filter(Boolean);
          else I.stop = true;
        }
      }
    }
  }
  if (!info.some(x => x.back)) return null;
  // scans and some exports repeat the "1." bracket start: only one start before an end counts
  let open = -1;
  info.forEach((I, i) => {
    if (I.start) { if (open < 0) open = i; else if (firstMark) I.start = null; else { info[open].start = null; open = i; } }
    if (I.stop) open = -1;
  });
  const order = [];
  let i = 0, start = 0, pass = 1;
  const done = new Set(); // backward repeats already used up
  let after = false; // just finished a repeat: the next measure may be its 2nd ending
  while (i < n && order.length < n * 4) {
    const I = info[i];
    if (after && !I.start) pass = 1;
    after = false;
    if (I.fwd && i !== start) { start = i; pass = 1; }
    if (I.start && !I.start.includes(pass)) { // not this time's ending: skip it
      while (i < n - 1 && !info[i].stop && !(info[i].back && i > 0)) i++;
      i++;
      continue;
    }
    order.push({ i, pass });
    if (I.back && !done.has(i)) {
      if (pass < I.back) { pass++; i = start; continue; }
      done.add(i);
      after = true; start = i + 1;
    } else if (I.stop && pass > 1) { pass = 1; start = i + 1; } // after the last ending
    i++;
  }
  return order.length > n ? order : null;
}

function stitchScannedParts(root, partNames) {
  const parts = children(root, 'part').map(p => {
    const measures = children(p, 'measure');
    const staves = Math.max(1, ...measures.map(m => parseInt(text(child(child(m, 'attributes'), 'staves'))) || 1));
    // Divisions and octave clef in force at the start of every measure (needed when switching fragments)
    let divisions = 1, clefOctave = 0;
    const states = measures.map(m => {
      const s = { divisions, clefOctave };
      for (const a of children(m, 'attributes')) {
        const d = child(a, 'divisions');
        if (d) divisions = parseFloat(text(d)) || 1;
        for (const clef of children(a, 'clef')) {
          const oc = child(clef, 'clef-octave-change');
          if ((clef.getAttribute('number') || '1') === '1') clefOctave = oc ? parseInt(text(oc)) || 0 : 0;
        }
      }
      return s;
    });
    return { id: p.getAttribute('id'), name: partNames[p.getAttribute('id')] || '', measures, states, staves };
  });
  const count = Math.min(...parts.map(p => p.measures.length));
  if (parts.length < 2 || !count || !parts.some(p => p.measures.some(m => m.hasAttribute('width')))) return null;
  const active = [];
  for (let i = 0; i < count; i++) active.push(parts.filter(p => p.measures[i].hasAttribute('width')));
  // Number of voices: what most measures show
  const freq = {};
  active.forEach(a => { if (a.length) freq[a.length] = (freq[a.length] || 0) + 1; });
  const lanes = Math.max(1, +Object.keys(freq).sort((a, b) => freq[b] - freq[a])[0] || 1);
  if (lanes >= parts.length) return null; // nothing fragmented
  const out = Array.from({ length: lanes }, () => ({ measures: [], names: {}, staves: 1 }));
  const last = out.map((_, k) => parts[Math.min(k, parts.length - 1)]);
  for (let i = 0; i < count; i++) {
    out.forEach((lane, k) => {
      const p = active[i][k] || last[k]; // missing staff: the fragment's own (empty) measure keeps the timing
      last[k] = p;
      lane.measures.push({ el: p.measures[i], state: p.states[i], src: p.id });
      if (active[i][k]) {
        lane.names[p.name] = (lane.names[p.name] || 0) + 1;
        lane.staves = Math.max(lane.staves, p.staves);
      }
    });
  }
  return out.map((lane, k) => {
    const named = Object.entries(lane.names).filter(([n]) => !isGenericName(n)).sort((a, b) => b[1] - a[1]);
    return { name: named.length ? named[0][0] : lane.staves > 1 ? 'Piano' : `Voice ${k + 1}`, measures: lane.measures, scanned: true };
  });
}

export function parseMusicXML(xml, opts = {}) {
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

  const tempos = [], measures = [], timeSigs = [], tracks = [], partStarts = [], nominal = [];
  const scanned = [...root.getElementsByTagName('software')].some(s => /audiveris/i.test(text(s)));
  const parts = (scanned && stitchScannedParts(root, partNames)) || children(root, 'part').map(p => ({
    name: partNames[p.getAttribute('id')], measures: children(p, 'measure').map(el => ({ el })), scanned,
  }));
  // Play repeats the way a recording does: |: ... :| twice, with 1st/2nd endings.
  const repeatOrder = playOrder(parts, opts.repeats === 'first'), order = opts.repeats === false ? null : repeatOrder;
  if (order) for (const part of parts) part.measures = order.map(({ i, pass }) => ({ ...part.measures[i], pass }));
  let partIndex = 0;
  for (const part of parts) {
    const pname = part.name || `Part ${partIndex + 1}`;
    let divisions = 1, pos = 0, transpose = 0, hasTranspose = false, clefOctave = 0, lastStart = 0;
    const voices = new Map();
    const openTies = {};
    let mIndex = 0, src = null, barLen = 4;
    const clefSigns = {}, rests = {}; // per staff: first clef (G/F/C); per voice: where it rests
    const starts = (partStarts[partIndex] = []); // where each measure starts in this part's own timeline

    for (const { el: measure, state, src: from, pass = 1 } of part.measures) {
      if (state && from !== src) ({ divisions, clefOctave } = state); // switched to another fragment
      src = from;
      const mStart = pos;
      let maxPos = pos;
      starts.push(mStart);
      if (partIndex === 0) measures.push({ number: measure.getAttribute('number') || String(mIndex + 1), beat: mStart, pass });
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
              const st = clef.getAttribute('number') || '1';
              clefSigns[st] = clefSigns[st] || text(child(clef, 'sign'));
            }
            const time = child(el, 'time');
            if (time && partIndex === 0) {
              const num = parseInt(text(child(time, 'beats'))) || 4;
              const den = parseInt(text(child(time, 'beat-type'))) || 4;
              timeSigs.push({ beat: pos, num, den });
            }
            if (time) barLen = (parseInt(text(child(time, 'beats'))) || 4) * 4 / (parseInt(text(child(time, 'beat-type'))) || 4);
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
            const voice = text(child(el, 'voice')) || '1';
            const staff = text(child(el, 'staff')) || '1';
            const key = staff.padStart(2, '0') + '|' + voice.padStart(2, '0');
            if (child(el, 'rest')) { if (!isChord) (rests[key] = rests[key] || []).push({ start, end: start + dur }); break; }
            const pitch = child(el, 'pitch');
            if (!pitch) break;
            let midi = (parseInt(text(child(pitch, 'octave'))) + 1) * 12 + STEP[text(child(pitch, 'step'))] + (parseFloat(text(child(pitch, 'alter'))) || 0);
            if (hasTranspose) midi += transpose;
            midi = Math.round(midi);
            if (!Number.isFinite(midi)) break;
            const tieTypes = children(el, 'tie').map(t => t.getAttribute('type'));
            const notations = child(el, 'notations');
            children(notations, 'tied').forEach(t => tieTypes.push(t.getAttribute('type')));
            const tieStop = tieTypes.includes('stop'), tieStart = tieTypes.includes('start');
            let lyric = '';
            const lys = children(el, 'lyric'); // verse 2 on the second time through
            const ly = lys.find(l => (l.getAttribute('number') || '1') === String(pass)) || lys[0];
            if (ly) {
              lyric = children(ly, 'text').map(text).join(' ').normalize('NFKC'); // OCR can return ligatures such as "ﬂ"
              const syl = text(child(ly, 'syllabic'));
              if (lyric && (syl === 'begin' || syl === 'middle')) lyric += '-';
            }
            if (!voices.has(key)) voices.set(key, { staff, voice, notes: [], clefOctave });
            const v = voices.get(key);
            v.clefOctave = clefOctave;
            const list = v.notes;
            if (isChord) { // chord: the highest note is the voice; the others are kept for closed scores (S+A on one staff)
              const prev = list[list.length - 1];
              if (prev && Math.abs(prev.start - start) < 1e-6) {
                (prev.chord = prev.chord || [{ midi: prev.midi, end: prev.end, tie: !!openTies[key] && openTies[key] === prev }]).push({ midi, end: start + dur, tie: tieStart });
                if (midi > prev.midi) prev.midi = midi;
              } else if (prev && tieStop) { // tied chord note: lengthen the note it continues
                const held = (prev.chord || []).find(c => c.midi === midi && c.tie);
                if (held) { held.end = start + dur; held.tie = tieStart; }
                else list.push({ start, end: start + dur, midi, lyric, lowOnly: true });
              } else if (prev) { // the top note is held (tied) while a lower note moves
                list.push({ start, end: start + dur, midi, lyric, lowOnly: true });
              }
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
      if (partIndex === 0) nominal.push(barLen);
    }
    starts.push(pos);

    let keys = [...voices.keys()].filter(k => voices.get(k).notes.length).sort();
    // Closed score: two voices share a staff (Soprano+Alto, Tenor+Bass), as chords or with stems up/down.
    const pairs = [];
    if (!/piano|pfte|keyboard|klavier|organ|orgel|accomp|guitar/i.test(pname)) {
      for (const st of new Set(keys.map(k => k.split('|')[0]))) {
        const own = keys.filter(k => k.startsWith(st + '|'));
        const notes = own.flatMap(k => voices.get(k).notes);
        const chords = notes.filter(n => n.chord).length;
        const counts = own.map(k => voices.get(k).notes.length).sort((a, b) => b - a);
        const second = notes.length - counts[0];
        const closed = notes.length >= 8 && (chords >= notes.length * (part.scanned ? 0.1 : 0.15) || (own.length > 1 && second >= notes.length * 0.15 && chords > 0));
        if (!closed) continue;
        const [upper, lower] = splitClosedStaff(own.map(k => ({ notes: voices.get(k).notes, rests: rests[k] || [] })));
        pairs.push({ staff: st, upper, lower, clef: clefSigns[st] || clefSigns['1'] || 'G' });
        own.forEach(k => voices.delete(k));
      }
      keys = [...voices.keys()].filter(k => voices.get(k).notes.length).sort();
    }
    for (const pr of pairs) {
      const named = closedNames(pname, pr.clef);
      tracks.push({ name: named[0], notes: monophonize(pr.upper), part: partIndex });
      tracks.push({ name: named[1], notes: monophonize(pr.lower), part: partIndex });
    }
    if (part.scanned) {
      // Scans invent extra "voices" for a few stray notes: fold small ones into the staff's main voice.
      for (const st of new Set(keys.map(k => k.split('|')[0]))) {
        const own = keys.filter(k => k.startsWith(st + '|')).sort((a, b) => voices.get(b).notes.length - voices.get(a).notes.length);
        const total = own.reduce((t, k) => t + voices.get(k).notes.length, 0);
        for (const k of own.slice(1)) {
          if (voices.get(k).notes.length >= total * 0.25) continue;
          const main = voices.get(own[0]);
          main.notes.push(...voices.get(k).notes);
          main.notes.sort((a, b) => a.start - b.start);
          voices.delete(k);
        }
      }
      keys = [...voices.keys()].filter(k => voices.get(k).notes.length).sort();
    }
    const staves = new Set(keys.map(k => k.split('|')[0]));
    const satbGuess = keys.length === 4 && staves.size === 2 ? ['Soprano', 'Alto', 'Tenor', 'Bass'] : null;
    keys.forEach((k, i) => {
      const v = voices.get(k);
      let name = pname;
      if (keys.length > 1) {
        if (satbGuess) name = `${satbGuess[i]} (${pname})`;
        else if (keys.length === 2 && staves.size === 1) name = `${pname} – ${i === 0 ? 'upper' : 'lower'}`;
        else if (keys.length === 2 && staves.size === 2) name = `${pname} – ${i === 0 ? 'right hand' : 'left hand'}`;
        else name = `${pname} – ${staves.size > 1 ? `staff ${+v.staff}, ` : ''}voice ${+v.voice}`;
      }
      let notes = monophonize(v.notes.filter(n => !n.lowOnly));
      // Some exporters write tenor parts at written pitch with only an octave clef: fix if it looks too high.
      if (v.clefOctave && /ten|^t\b/i.test(name)) {
        const med = median(notes.map(n => n.midi));
        if (med > 64) notes.forEach(n => n.midi += 12 * v.clefOctave);
      }
      tracks.push({ name, notes, part: partIndex });
    });
    partIndex++;
  }
  alignToBarGrid(partStarts, nominal, tracks, measures, tempos, timeSigs, scanned);
  return { ...buildSong({ title, tracks, measures, tempos, timeSigs }), hasRepeats: !!repeatOrder };
}

// Names for the two voices of a shared staff: from the part name ("Soprano Alto", "Men"), else by clef.
function closedNames(pname, clef) {
  const n = pname.toLowerCase();
  if (/sop/.test(n) && /alt/.test(n)) return ['Soprano', 'Alto'];
  if (/ten/.test(n) && /bas/.test(n)) return ['Tenor', 'Bass'];
  if (/bar/.test(n) && /bas/.test(n)) return ['Baritone', 'Bass'];
  if (/wom|ladies|dames|frauen/.test(n)) return ['Soprano', 'Alto'];
  if (/men|heren|männer/.test(n)) return ['Tenor', 'Bass'];
  return clef === 'F' ? ['Tenor', 'Bass'] : ['Soprano', 'Alto'];
}

// Split a staff that carries two voices into an upper and a lower line. At every moment the highest
// note goes up and the lowest down; a single note is sung by both (unison), unless the other line is
// still holding a note or has a rest there.
function splitClosedStaff(vs) {
  const ev = [];
  vs.forEach((v, vi) => v.notes.forEach(n => ev.push({ n, vi })));
  ev.sort((a, b) => a.n.start - b.n.start);
  const restsAt = (vi, t) => vs.some((v, j) => j !== vi && v.rests.some(r => r.start <= t + 1e-6 && r.end > t + 1e-6));
  const upper = [], lower = [];
  const add = (list, start, p, lyric) => {
    const last = list[list.length - 1];
    if (last && last.tie && last.midi === p.midi && Math.abs(last.end - start) < 1e-3) { last.end = p.end; last.tie = p.tie; return; }
    list.push({ start, end: p.end, midi: p.midi, lyric, tie: p.tie });
  };
  for (let i = 0; i < ev.length;) {
    const t = ev[i].n.start;
    const group = [];
    while (i < ev.length && Math.abs(ev[i].n.start - t) < 1e-6) group.push(ev[i++]);
    const pitches = group.flatMap(({ n, vi }) => (n.chord || [{ midi: n.midi, end: n.end, tie: false }])
      .map(p => ({ ...p, end: p.midi === n.midi ? Math.max(p.end, n.end) : p.end, vi })));
    pitches.sort((a, b) => b.midi - a.midi);
    const lyric = group.map(g => g.n.lyric).find(Boolean) || '';
    const hi = pitches[0], lo = pitches[pitches.length - 1];
    if (hi.midi !== lo.midi) { add(upper, t, hi, lyric); add(lower, t, lo, lyric); continue; }
    const upBusy = upper.length && upper[upper.length - 1].end > t + 1e-3;
    const loBusy = lower.length && lower[lower.length - 1].end > t + 1e-3;
    const otherRests = restsAt(hi.vi, t);
    const isTopVoice = hi.vi === 0;
    if (upBusy && !loBusy) add(lower, t, hi, lyric);
    else if (loBusy && !upBusy) add(upper, t, hi, lyric);
    else if (otherRests) add(isTopVoice ? upper : lower, t, hi, lyric);
    else { add(upper, t, hi, lyric); add(lower, t, hi, lyric); }
  }
  for (const n of [...upper, ...lower]) delete n.tie;
  return [upper, lower];
}

// Choir scores often print the words once for several voices (e.g. only under the Soprano/Alto staff).
// A voice with few words borrows them from a voice that starts a note at the same moment.
// Also tidies OCR noise around words ("**Ding", "Ding '").
function shareLyrics(tracks, measures) {
  for (const t of tracks) for (const n of t.notes) {
    if (n.lyric) n.lyric = n.lyric.replace(/^[^\p{L}\d(]+/u, '').replace(/\s+['`´"*]+(?=-?$)/u, '').trim();
  }
  const isAccomp = t => /piano|pfte|keyboard|klavier|organ|orgel|accomp|guitar/i.test(t.name);
  const sources = tracks.filter(t => !isAccomp(t) && t.notes.filter(n => n.lyric).length >= t.notes.length * 0.5);
  for (const t of tracks) {
    if (isAccomp(t) || t.notes.filter(n => n.lyric).length >= t.notes.length * 0.6) continue;
    const others = sources.filter(o => o !== t);
    if (!others.length) continue;
    const at = new Map();
    for (const o of others) for (const n of o.notes) {
      const k = Math.round(n.start * 1000);
      if (n.lyric && !at.has(k)) at.set(k, n.lyric);
    }
    for (const n of t.notes) if (!n.lyric) n.lyric = at.get(Math.round(n.start * 1000)) || '';
  }
  // Bar by bar: where a voice has (almost) no words in a bar but another voice sings the same rhythm
  // there with words (choirs often sing the same text together; the scan only caught one copy).
  if (!measures?.length) return;
  const singers = tracks.filter(t => !isAccomp(t));
  const bounds = measures.map(m => m.beat);
  const barOf = b => { let lo = 0, hi = bounds.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bounds[m] <= b + 1e-6) lo = m; else hi = m - 1; } return lo; };
  const byBar = t => { const m = new Map(); for (const n of t.notes) { const k = barOf(n.start); if (!m.has(k)) m.set(k, []); m.get(k).push(n); } return m; };
  const bars = new Map(singers.map(t => [t, byBar(t)]));
  for (const t of singers) {
    for (const [bar, notes] of bars.get(t)) {
      if (notes.length < 2 || notes.filter(n => n.lyric).length > notes.length * 0.25) continue;
      let best = null, bestScore = 0;
      for (const o of singers) {
        if (o === t) continue;
        const on = new Map((bars.get(o).get(bar) || []).filter(n => n.lyric).map(n => [Math.round(n.start * 1000), n.lyric]));
        if (on.size < 2) continue;
        const score = notes.filter(n => on.has(Math.round(n.start * 1000))).length / notes.length;
        if (score > bestScore) { bestScore = score; best = on; }
      }
      if (best && bestScore >= 0.6) for (const n of notes) if (!n.lyric) n.lyric = best.get(Math.round(n.start * 1000)) || '';
    }
  }
}

// Every part keeps its own clock, so one misread rhythm (common in scans) would push that voice out of
// step with the others for the rest of the song. Put all parts on one bar grid: each measure gets the
// length most parts agree on (or the time signature's), and notes keep their place inside the measure.
function alignToBarGrid(partStarts, nominal, tracks, measures, tempos, timeSigs, scanned) {
  const count = Math.min(...partStarts.map(s => s.length - 1));
  if (!(count > 0)) return;
  const lens = [];
  for (let m = 0; m < count; m++) {
    const votes = new Map();
    for (const s of partStarts) { const l = Math.round((s[m + 1] - s[m]) * 1e4) / 1e4; votes.set(l, (votes.get(l) || 0) + 1); }
    const top = Math.max(...votes.values());
    const best = [...votes.keys()].filter(l => votes.get(l) === top);
    const nom = nominal[m] ?? 4;
    lens.push(best.length === 1 ? best[0] : best.some(l => Math.abs(l - nom) < 1e-3) ? nom : Math.max(...best));
  }
  if (scanned) {
    // A scan can misread a rhythm in every voice of a bar at once (an extra or missing beat). A bar length
    // that differs from the time signature and occurs only once or twice is such a misreading; real changes
    // (a 9/8 section) recur. The first and last bars may be short (pickup / final bar).
    const freq = {};
    lens.forEach(l => { freq[l] = (freq[l] || 0) + 1; });
    for (let m = 1; m < count - 1; m++) {
      const nom = nominal[m] ?? 4;
      if (Math.abs(lens[m] - nom) > 1e-3 && freq[lens[m]] < 3) lens[m] = nom;
    }
  }
  const grid = [0];
  lens.forEach((l, m) => grid.push(grid[m] + l));
  const mapper = starts => (t, isEnd) => {
    let m = 0;
    while (m < count - 1 && (isEnd ? starts[m + 1] < t - 1e-6 : starts[m + 1] <= t + 1e-6)) m++;
    return grid[m] + (t - starts[m]);
  };
  const maps = partStarts.map(mapper);
  for (const t of tracks) {
    const map = maps[t.part];
    for (const n of t.notes) { n.start = map(n.start); n.end = Math.max(n.start + 1e-3, map(n.end, true)); }
    t.notes = monophonize(t.notes.sort((a, b) => a.start - b.start));
    delete t.part;
  }
  measures.forEach((x, i) => { if (i <= count) x.beat = grid[i]; });
  for (const list of [tempos, timeSigs]) for (const x of list) x.beat = maps[0](x.beat);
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
  // (a rehearsal piano part is left out of the count)
  const voices = tracks.filter(t => !/piano|keyboard|klavier|accomp/i.test(t.name));
  if (voices.length === 4 && (voices.every(t => isGenericName(base(t))) || new Set(voices.map(base)).size === 1)) {
    ['Soprano', 'Alto', 'Tenor', 'Bass'].forEach((n, i) => { voices[i].name = n; });
  }
  // Several voices without a real name (or with a misread one such as "Voice %"): number them in order
  const unnamed = tracks.filter(t => isGenericName(base(t)) && !/piano|keyboard|klavier|accomp/i.test(t.name));
  if (unnamed.length > 1) unnamed.forEach((t, i) => { t.name = `Voice ${i + 1}`; });
  // Same name twice (e.g. two staves of Soprano+Alto): number them
  const seen = {};
  tracks.forEach(t => { seen[t.name] = (seen[t.name] || 0) + 1; });
  const nth = {};
  tracks.forEach(t => { if (seen[t.name] > 1) { nth[t.name] = (nth[t.name] || 0) + 1; t.name = `${t.name} ${nth[t.name]}`; } });
  shareLyrics(tracks, measures);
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
