import { parseScoreFile, midiName, READER_VERSION } from './parsers.js';
import * as store from './storage.js';
import { AudioEngine } from './audio.js';
import { Session, DIFFICULTIES } from './game.js';
import { PitchDetector, freqToMidi, levelOf } from './pitch.js';
import { PdfView } from './pdfview.js';
import { syncSong, syncKey } from './sync.js';
import { lyricsFromPdf, PDF_LYRICS_VERSION } from './pdflyrics.js';
import { SCAN_SERVER, APP_VERSION } from './config.js';

const IS_MOBILE = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || matchMedia('(pointer: coarse)').matches;
const NARROW = () => window.innerWidth < 900;
let pdfView = null;
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not allowed: ignore */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.screen === 'sing') keepAwake(true); });
function openPdf(container) {
  if (pdfView) pdfView.destroy();
  pdfView = new PdfView(container);
  pdfView.open(state.rec.files.pdf.blob);
}

const engine = new AudioEngine();
const app = document.getElementById('app');
const COLORS = ['#ff4d8d', '#3ec5ff', '#ffd23f', '#5df28a', '#b98cff', '#ff8c42', '#4dffe1', '#ff5c5c'];
const state = { screen: 'library', rec: null, song: null, settings: null, devices: [], tests: new Map(), pdfUrl: null };
let session = null;
let players = loadPlayers();

// ---------------------------------------------------------------- helpers
function loadPlayers() { try { return JSON.parse(localStorage.getItem('cp-players')) || []; } catch { return []; } }
function savePlayers() { localStorage.setItem('cp-players', JSON.stringify(players)); }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fileRec = f => ({ name: f.name, type: f.type, blob: f });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

function toast(msg, ms = 3500) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), ms);
}

async function refreshDevices() {
  try { state.devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'); }
  catch { state.devices = []; }
}

function stopTests() {
  for (const t of state.tests.values()) cancelAnimationFrame(t.raf);
  state.tests.clear();
}

function teardown() {
  stopTests();
  if (session) { session.stop(); session = null; }
  if (state.pdfUrl) { URL.revokeObjectURL(state.pdfUrl); state.pdfUrl = null; }
  if (pdfView) { pdfView.destroy(); pdfView = null; }
  keepAwake(false);
}

let saveTimer = 0;
function saveSettingsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 400);
}
async function saveSettings() {
  if (!state.rec) return;
  state.rec.settings = state.settings;
  await store.putSong(state.rec);
}

// ---------------------------------------------------------------- library
async function showLibrary() {
  teardown();
  engine.releaseInputs();
  state.screen = 'library';
  state.rec = state.song = null;
  const songs = (await store.listSongs()).sort((a, b) => b.created - a.created);
  app.innerHTML = `
  <div class="screen library">
    <header class="hero">
      <div class="logo">♫</div>
      <div><h1>Choir Practice <span class="version">version ${APP_VERSION}</span></h1><p>Pick your voice part, sing along, and see how well you hit the notes.</p></div>
    </header>
    <div class="lib-grid">
      <section class="card add">
        <h2>Add a song</h2>
        <form id="add-form">
          <label>Title<input name="title" placeholder="Taken from the file if left empty"></label>
          <label class="file"><span>🎼 Notes <small>MusicXML (.musicxml / .xml / .mxl) or MIDI</small></span><input type="file" name="score" accept=".musicxml,.xml,.mxl,.mid,.midi,.kar"></label>
          <label class="file"><span>📄 Sheet music <small>PDF or photo. Without a notes file, the notes are scanned from it</small></span><input type="file" name="pdf" accept="application/pdf,.pdf,image/*"></label>
          <label class="file"><span>🎧 Recording <small>optional — mp3, wav, m4a, ogg…</small></span><input type="file" name="audio" accept="audio/*"></label>
          <button class="primary" type="submit">Add song</button>
        </form>
        <details class="help">
          <summary>I only have a PDF — how do I get the notes?</summary>
          <p>The app needs the notes in a machine-readable form to know what each voice sings. A PDF is only a picture of the score, so convert it once:</p>
          <ul>
            <li><b>MuseScore Studio</b> (free): <i>File → Import PDF…</i> recognises the score online. Check it, then <i>File → Export → MusicXML</i>.</li>
            <li><b>Audiveris</b> (free, open source, offline): opens a PDF and exports <i>.mxl</i>.</li>
            <li>Many choir scores on <b>CPDL</b> (cpdl.org) already come with MusicXML or MIDI files, and choir “learning tracks” are often MIDI files with one track per voice.</li>
          </ul>
          <p>Add the PDF too: you see it next to the notes while you sing.</p>
        </details>
      </section>
      <section class="songs">
        <div class="songs-head"><h2>Your songs</h2><button class="ghost" data-act="demo">+ Add demo song (SATB)</button></div>
        ${songs.length ? songs.map(songCard).join('') : '<p class="empty">No songs yet. Add one on the left, or try the demo.</p>'}
      </section>
    </div>
  </div>`;
  refreshVoiceLists(songs).then(() => syncAll());
}

// ---------------------------------------------------------------- recording sync
// Notes are read with the repeat reading that matched the recording best.
function readRec(rec) {
  const ok = rec.sync && rec.sync.key === syncKey(rec, READER_VERSION);
  return rec.files.score.blob.arrayBuffer().then(buf => parseScoreFile(rec.files.score.name, buf, { repeats: ok ? rec.sync.repeats : true }));
}
const needsSync = rec => rec.files?.score && rec.files?.audio && rec.sync?.key !== syncKey(rec, READER_VERSION) && rec.syncFailed !== syncKey(rec, READER_VERSION);
const syncing = new Map(); // song id -> promise

function syncRec(id) {
  if (syncing.has(id)) return syncing.get(id);
  const job = (async () => {
    const rec = await store.getSong(id);
    if (!rec || !needsSync(rec)) return rec;
    const key = syncKey(rec, READER_VERSION);
    const buf = await rec.files.score.blob.arrayBuffer();
    let result = null;
    try { result = await syncSong(rep => parseScoreFile(rec.files.score.name, buf, { repeats: rep }), rec.files.audio.blob); }
    catch (e) { console.warn('sync failed', e); }
    const fresh = await store.getSong(id); // may have changed meanwhile
    if (!fresh || syncKey(fresh, READER_VERSION) !== key) return fresh;
    if (result) { fresh.sync = { key, ...result, at: Date.now() }; delete fresh.syncFailed; }
    else fresh.syncFailed = key;
    await store.putSong(fresh);
    return fresh;
  })().finally(() => syncing.delete(id));
  syncing.set(id, job);
  return job;
}

// ---------------------------------------------------------------- words from the PDF's text
// A scanned song whose PDF was made on a computer has the exact words as text in the PDF:
// they fill in (and correct) the words the scan read from the picture.
const pdfLyricsKey = rec => {
  const s = rec.files?.score, p = rec.files?.pdf;
  if (!s || !p || !/\(scanned\)/.test(s.name) || (p.type || '').startsWith('image/')) return null;
  return [PDF_LYRICS_VERSION, p.blob?.size, s.blob?.size].join('|');
};
const pdfLyricsJobs = new Map();
function addPdfLyrics(id) { // -> { filled, fixed } when words were added, else null
  if (pdfLyricsJobs.has(id)) return pdfLyricsJobs.get(id);
  const job = (async () => {
    const rec = await store.getSong(id);
    const key = rec && pdfLyricsKey(rec);
    if (!key || rec.pdfLyrics === key) return null;
    let r = null;
    try { r = await lyricsFromPdf(await rec.files.score.blob.text(), rec.files.pdf.blob); }
    catch (e) { console.warn('PDF words', e); return null; } // e.g. offline: try again next time
    const fresh = await store.getSong(id);
    if (!fresh || pdfLyricsKey(fresh) !== key) return null;
    const changed = !!(r && (r.filled || r.fixed));
    if (changed) {
      const old = fresh.files.score;
      fresh.files.score = fileRec(new File([r.xml], old.name, { type: old.type || 'application/vnd.recordare.musicxml+xml' }));
    }
    fresh.pdfLyrics = pdfLyricsKey(fresh);
    await store.putSong(fresh);
    return changed ? r : null;
  })().finally(() => pdfLyricsJobs.delete(id));
  pdfLyricsJobs.set(id, job);
  return job;
}

async function syncAll() {
  const songs = await store.listSongs();
  let any = false;
  for (const r0 of songs) {
    if (pdfLyricsKey(r0) && r0.pdfLyrics !== pdfLyricsKey(r0)) await addPdfLyrics(r0.id);
    const r = await store.getSong(r0.id);
    if (!r || !needsSync(r)) continue;
    await syncRec(r.id);
    any = true;
  }
  if (any && state.screen === 'library') showLibraryQuiet();
}
async function showLibraryQuiet() {
  const songs = (await store.listSongs()).sort((a, b) => b.created - a.created);
  const box = app.querySelector('.songs');
  if (!box || state.screen !== 'library') return;
  box.querySelectorAll('.song-card').forEach(el => el.remove());
  box.insertAdjacentHTML('beforeend', songs.map(songCard).join(''));
}

// Re-read notes files with this app version's reader, so improvements also reach songs added earlier.
async function refreshVoiceLists(songs) {
  let changed = false;
  for (const rec of songs) {
    if (!rec.files?.score || rec.readBy === READER_VERSION) continue;
    try {
      const song = await parseScoreFile(rec.files.score.name, await rec.files.score.blob.arrayBuffer());
      const names = song.tracks.map(t => t.name);
      const fresh = await store.getSong(rec.id); // re-read: a scan may have changed it meanwhile
      if (!fresh?.files?.score) continue; // (opening a song re-checks its voices anyway)
      if (JSON.stringify(names) !== JSON.stringify(fresh.trackNames || [])) { fresh.trackNames = names; fresh.settings = null; changed = true; }
      fresh.readBy = READER_VERSION;
      await store.putSong(fresh);
    } catch { /* shown when the song is opened */ }
  }
  if (changed && state.screen === 'library') showLibrary();
}

function songCard(r) {
  const f = r.files || {};
  return `<div class="song-card">
    <div class="song-main">
      <h3>${esc(r.title)}</h3>
      <div class="chips">${(r.trackNames || []).map(n => `<span class="chip">${esc(n)}</span>`).join('')}</div>
      <div class="files">${f.score ? '🎼 notes' : '⚠ no notes file yet'}${f.pdf ? ' · 📄 PDF' : ''}${f.audio ? ' · 🎧 recording' + (f.score && r.sync?.key === syncKey(r, READER_VERSION) ? ' (synced)' : '') : ''}${r.highscores?.length ? ` · 🏆 best ${Math.max(...r.highscores.map(h => h.score))}` : ''}</div>
    </div>
    <div class="song-actions">
      <button class="primary" data-act="open" data-id="${r.id}">Practise</button>
      <button class="ghost danger" data-act="delete" data-id="${r.id}">Delete</button>
    </div>
  </div>`;
}

async function readScore(file) {
  const song = await parseScoreFile(file.name, await file.arrayBuffer());
  if (!song.tracks.length) throw new Error('no notes found in this file');
  return song;
}

async function addSong(form) {
  const sf = form.score.files[0], pf = form.pdf.files[0], af = form.audio.files[0];
  if (!sf && !pf) { toast('Choose at least a notes file (MusicXML / MIDI) or a PDF.'); return; }
  let song = null;
  if (sf) {
    try { song = await readScore(sf); }
    catch (e) { toast('Could not read the notes file: ' + e.message, 6000); return; }
  }
  const rec = {
    id: uid(),
    title: form.title.value.trim() || song?.title || (sf || pf).name.replace(/\.[^.]+$/, ''),
    created: Date.now(),
    files: { score: sf ? fileRec(sf) : null, pdf: pf ? fileRec(pf) : null, audio: af ? fileRec(af) : null },
    trackNames: song ? song.tracks.map(t => t.name) : [],
    settings: null,
    highscores: [],
  };
  await store.putSong(rec);
  await openSong(rec.id);
  if (!sf && pf) startScan();
}

async function addDemo() {
  const res = await fetch('demo/old-hundredth.musicxml');
  const blob = await res.blob();
  const file = new File([blob], 'old-hundredth.musicxml', { type: 'application/vnd.recordare.musicxml+xml' });
  const song = await readScore(file);
  const rec = {
    id: uid(), title: 'Old Hundredth (demo, SATB)', created: Date.now(),
    files: { score: fileRec(file), pdf: null, audio: null },
    trackNames: song.tracks.map(t => t.name), settings: null, highscores: [],
  };
  await store.putSong(rec);
  showLibrary();
}

// ---------------------------------------------------------------- song setup
function defaultSettings(song) {
  return {
    difficulty: 1, tempo: 100, startM: 0, endM: song ? song.measures.length - 1 : 0,
    loop: false, countIn: true, ghosts: false, latency: IS_MOBILE ? 180 : 100, bpm: '', window: 9,
    audioOffset: 0, audioVolume: 0.8, followRec: true, showPdf: !NARROW(), volumes: {}, playerVoices: {},
  };
}

function guessVoice(p, idx, song) {
  if (!song) return -1;
  const names = song.tracks.map(t => t.name.toLowerCase());
  if (p.lastVoice) {
    const exact = names.indexOf(p.lastVoice.toLowerCase());
    if (exact >= 0) return exact;
    const kind = { s: /sop|^s\b|^s\d/, a: /alt|^a\b|^a\d/, t: /ten|^t\b|^t\d/, b: /bas|^b\b|^b\d/ }[p.lastVoice.trim()[0]?.toLowerCase()];
    if (kind) { const i = names.findIndex(n => kind.test(n)); if (i >= 0) return i; }
  }
  return idx < song.tracks.length ? idx : -1;
}

async function openSong(id, err = '') {
  teardown();
  let rec = await store.getSong(id);
  if (!rec) return showLibrary();
  if (pdfLyricsKey(rec) && rec.pdfLyrics !== pdfLyricsKey(rec)) {
    const r = await addPdfLyrics(id);
    rec = (await store.getSong(id)) || rec;
    if (r) toast(`Took the words from the PDF's text: ${r.filled} word(s) added${r.fixed ? `, ${r.fixed} misread word(s) corrected` : ''}.`, 6000);
  }
  let song = null;
  if (rec.files.score) {
    try { song = await readRec(rec); }
    catch (e) { err = e.message; }
  }
  // A newer app version can read the same notes file differently (e.g. stitched scan fragments):
  // refresh the voice list, and drop settings that point at the old voices.
  const names = song ? song.tracks.map(t => t.name) : null;
  if (names && JSON.stringify(names) !== JSON.stringify(rec.trackNames || [])) {
    rec.trackNames = names;
    rec.settings = null;
    await store.putSong(rec);
  }
  state.screen = 'setup';
  state.rec = rec;
  state.song = song;
  const s = (state.settings = Object.assign(defaultSettings(song), rec.settings || {}));
  if (song) {
    const L = song.measures.length - 1;
    if (s.mCount !== song.measures.length) { s.startM = 0; s.endM = L; s.mCount = song.measures.length; } // e.g. repeats now played
    s.startM = clamp(s.startM | 0, 0, L);
    s.endM = clamp(s.endM ?? L, s.startM, L);
    players.forEach((p, i) => {
      if (s.playerVoices[p.id] == null || s.playerVoices[p.id] >= song.tracks.length) s.playerVoices[p.id] = guessVoice(p, i, song);
    });
  }
  await refreshDevices();
  renderSetup(err);
  if (needsSync(rec)) {
    syncRec(rec.id).then(fresh => {
      if (state.screen !== 'setup' || state.rec?.id !== rec.id || !fresh) return;
      if (fresh.sync?.key === syncKey(fresh, READER_VERSION)) {
        toast(`The notes now follow the recording${fresh.sync.quality < 0.7 ? ' — but not everywhere: the notes and the recording differ in places' : ''}.`, 5000);
        openSong(rec.id);
      } else renderSetup();
    });
  }
  // Resume a scan that was still running when the app was closed.
  if (rec.scanJob && !rec.files.score && Date.now() - rec.scanJob.at < 55 * 60e3 && !scanJob) startScan();
}

// A singer's part: one voice, or several fragments combined (stored as a number or an array).
function voicesOf(pid) {
  const v = state.settings?.playerVoices[pid];
  const n = state.song?.tracks.length || 0;
  return (Array.isArray(v) ? v : [v]).filter(i => Number.isInteger(i) && i >= 0 && i < n);
}
const spanText = t => {
  const M = state.song.measures;
  return t.span ? `m. ${M[t.span[0]]?.number ?? ''}–${M[t.span[1]]?.number ?? ''}` : '';
};

function playerRow(p) {
  const s = state.settings, tracks = state.song?.tracks || [];
  const sel = voicesOf(p.id);
  const v = sel.length === 1 ? sel[0] : -1;
  const devs = state.devices;
  const hasLabels = devs.some(d => d.label);
  return `<div class="player" data-pid="${p.id}">
    <input type="color" value="${esc(p.color)}" data-pf="color" title="Colour">
    <input class="pname" value="${esc(p.name)}" data-pf="name" title="Name">
    <select data-pf="voice" title="Voice part">
      <option value="-1"${!sel.length ? ' selected' : ''}>— not singing —</option>
      ${sel.length > 1 ? `<option value="combo" selected>Combined: ${esc(sel.map(i => tracks[i].name).join(' + ')).slice(0, 60)}</option>` : ''}
      ${tracks.map((t, i) => `<option value="${i}"${i === v ? ' selected' : ''}>${esc(t.name)}${tracks.length > 4 ? ' · ' + spanText(t) : ''}</option>`).join('')}
    </select>
    ${tracks.length > 1 ? '<button class="ghost small" data-act="combine" title="Sing several voice fragments as one part (useful after scanning)">⊕ Combine</button>' : ''}
    <select data-pf="deviceId" title="Microphone">
      <option value="">Default microphone</option>
      ${devs.filter(d => d.deviceId && d.deviceId !== 'default').map((d, i) => `<option value="${esc(d.deviceId)}"${d.deviceId === p.deviceId ? ' selected' : ''}>${esc(d.label || (hasLabels ? '' : 'Microphone ' + (i + 1)))}</option>`).join('')}
    </select>
    <select data-pf="channel" title="Input channel">
      <option value="mono"${p.channel === 'mono' ? ' selected' : ''}>All channels</option>
      <option value="left"${p.channel === 'left' ? ' selected' : ''}>Left / input 1</option>
      <option value="right"${p.channel === 'right' ? ' selected' : ''}>Right / input 2</option>
    </select>
    <span class="mic-test"><button class="ghost small" data-act="test">Test mic</button><span class="meter"><i></i></span><span class="pitch">–</span></span>
    <button class="ghost small danger remove" data-act="remove-player" title="Remove singer">✕</button>
  </div>`;
}

function mixRow(t, i) {
  const vol = state.settings.volumes[i] ?? 0.7;
  return `<div class="mix-row">
    <span class="tname">${esc(t.name)}${state.song.tracks.length > 4 ? ` <small>${spanText(t)}</small>` : ''}</span>
    <span class="range">${midiName(t.range[0])}–${midiName(t.range[1])}</span>
    <input type="range" min="0" max="1" step="0.05" value="${vol}" data-vol="${i}">
  </div>`;
}

function renderSetup(err = '') {
  const { rec, song } = state, s = state.settings;
  const tracks = song?.tracks || [], f = rec.files;
  const mopts = song ? song.measures.map((m, i) => `<option value="${i}">${esc(m.number)}${m.pass > 1 ? ` (${m.pass}${m.pass === 2 ? 'nd' : m.pass === 3 ? 'rd' : 'th'} time)` : ''}</option>`).join('') : '';
  const synced = f.score && f.audio && rec.sync?.key === syncKey(rec, READER_VERSION);
  const bpm0 = song ? Math.round(song.tempos[0].bpm) : '';
  const hs = (rec.highscores || []).slice().sort((a, b) => b.score - a.score).slice(0, 10);
  app.innerHTML = `
  <div class="screen setup">
    <div class="screen-bar">
      <button class="ghost" data-act="library">← Songs</button>
      <h1>${esc(rec.title)}</h1>
      <div class="spacer"></div>
      ${f.pdf ? '<button class="ghost" data-act="view-pdf">📄 Open sheet music</button>' : ''}
      <button class="primary big" data-act="start" ${song ? '' : 'disabled'}>▶ Sing</button>
    </div>
    ${err ? `<div class="alert">Could not read the notes file: ${esc(err)}</div>` : ''}
    ${!f.score ? (f.pdf
      ? '<div class="alert scan-alert"><span>This song has no notes yet.</span><button class="primary" data-act="scan">🔍 Scan the sheet music for notes</button></div>'
      : '<div class="alert">This song has no notes file yet. Add a MusicXML or MIDI file (or a PDF to scan) under <b>Files</b> to be able to sing it.</div>') : ''}
    <div class="setup-grid">
      <section class="card singers">
        <h2>Singers</h2>
        <div id="players">${players.length ? players.map(playerRow).join('') : '<p class="hint">No singers yet. Add one to be scored, or just press Sing to listen.</p>'}</div>
        <div class="row">
          <button data-act="add-player">+ Add singer</button>
          <button class="ghost" data-act="mics">🎤 Allow microphones</button>
          <label class="check"><input type="checkbox" data-aec ${engine.echoCancellation ? 'checked' : ''}> Echo cancellation (no headphones)</label>
          <label class="check">Mic sensitivity <select data-sens>${['Normal', 'High', 'Very high (boosts quiet mics)'].map((t, i) => `<option value="${i}" ${engine.sensitivity === i ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        </div>
        <p class="hint">Wear headphones so the microphone only hears you. Several singers can share one stereo audio interface: give each one Left or Right. You are scored on the pitch class, so singing an octave higher or lower still counts.</p>
      </section>

      <section class="card">
        <h2>Voices &amp; mix</h2>
        ${tracks.map(mixRow).join('') || '<p class="hint">No voices.</p>'}
        ${f.audio ? `<div class="mix-row"><span class="tname">🎧 Recording</span><span class="range"></span><input type="range" min="0" max="1" step="0.05" value="${s.audioVolume}" data-s="audioVolume" data-type="num"></div>` : ''}
        <div class="row">
          <button class="ghost small" data-act="mix-all">All voices</button>
          <button class="ghost small" data-act="mix-mine">Only my part</button>
          <button class="ghost small" data-act="mix-others">Without my part</button>
        </div>
      </section>

      <section class="card">
        <h2>Practice</h2>
        <div class="form">
          <label>Difficulty<select data-s="difficulty" data-type="num">${DIFFICULTIES.map((d, i) => `<option value="${i}"${i === s.difficulty ? ' selected' : ''}>${d}${i === 0 ? ' (±2 semitones)' : i === 1 ? ' (±1 semitone)' : ' (exact)'}</option>`).join('')}</select></label>
          <label>Tempo<span class="inline"><input type="range" min="40" max="130" step="5" value="${s.tempo}" data-s="tempo" data-type="num"><output>${s.tempo}%</output></span></label>
          <label>From measure<select data-s="startM" data-type="num">${mopts}</select></label>
          <label>To measure<select data-s="endM" data-type="num">${mopts}</select></label>
          <label class="check"><input type="checkbox" data-s="loop" ${s.loop ? 'checked' : ''}> Loop this section</label>
          <label class="check"><input type="checkbox" data-s="countIn" ${s.countIn ? 'checked' : ''}> Count-in (one measure of clicks)</label>
          <label class="check"><input type="checkbox" data-s="ghosts" ${s.ghosts ? 'checked' : ''}> Show the other voices faintly</label>
          ${f.pdf ? `<label class="check"><input type="checkbox" data-s="showPdf" ${s.showPdf ? 'checked' : ''}> Show sheet music while singing</label>` : ''}
        </div>
        <details class="adv">
          <summary>Timing &amp; sync</summary>
          <div class="form">
            <label>Tempo override (BPM)<input type="number" min="20" max="300" step="1" placeholder="${bpm0} (from the score)" value="${esc(s.bpm)}" data-s="bpm"></label>
            <label>Latency compensation (ms)<input type="number" min="0" max="500" step="10" value="${s.latency}" data-s="latency" data-type="num"></label>
            <label>Visible time window (s)<input type="number" min="4" max="20" step="1" value="${s.window}" data-s="window" data-type="num"></label>
            ${f.audio && f.score ? `<label class="check"><input type="checkbox" data-s="followRec" ${s.followRec !== false ? 'checked' : ''} ${synced ? '' : 'disabled'}> Notes follow the recording's timing</label>
            <p class="hint">${synced ? `✓ Synced to the recording${rec.sync.quality < 0.7 ? ` — about ${Math.round(rec.sync.quality * 100)}% fits well; where the notes and the recording differ (misread repeats, extra bars) it can drift` : ''}.` : syncing.has(rec.id) ? '⏳ Listening to the recording to line the notes up…' : rec.syncFailed ? '⚠ Could not sync to this recording.' : ''}
            <button class="ghost small" data-act="resync" ${syncing.has(rec.id) ? 'disabled' : ''}>🔄 Sync again</button></p>` : ''}
            ${f.audio ? `<label>Recording offset (s)<input type="number" step="0.05" value="${s.audioOffset}" data-s="audioOffset" data-type="num"></label>
            <p class="hint">${synced && s.followRec !== false ? 'Fine-tuning: a positive offset makes the recording play earlier, negative later. A tempo override switches the sync off.' : 'Offset = the time in the recording where the first measure starts. If the recording is faster or slower than the score, set the tempo override to its BPM.'}</p>` : ''}
          </div>
        </details>
      </section>

      <section class="card">
        <h2>Files</h2>
        ${fileRow('score', '🎼 Notes', '.musicxml,.xml,.mxl,.mid,.midi,.kar')}
        ${fileRow('pdf', '📄 Sheet music', 'application/pdf,.pdf,image/*')}
        ${f.pdf ? `<div class="row"><button class="ghost small" data-act="scan">🔍 ${f.score ? 'Scan the sheet music again' : 'Scan the sheet music for notes'}</button>${f.score ? '<button class="ghost small" data-act="download-score">⬇ Download notes file</button>' : ''}</div>` : ''}
        ${fileRow('audio', '🎧 Recording', 'audio/*')}
        <label>Song title<input value="${esc(rec.title)}" data-title></label>
      </section>

      <section class="card">
        <h2>High scores</h2>
        ${hs.length ? `<table class="hs"><tr><th>Singer</th><th>Voice</th><th>Score</th><th>Level</th><th>Measures</th><th>Date</th></tr>
          ${hs.map(h => `<tr><td>${esc(h.player)}</td><td>${esc(h.voice)}</td><td><b>${h.score}</b></td><td>${esc(h.difficulty)}${h.tempo !== 100 ? ` · ${h.tempo}%` : ''}</td><td>${esc(h.range)}</td><td>${new Date(h.date).toLocaleDateString()}</td></tr>`).join('')}</table>`
        : '<p class="hint">Sing the song (without looping) to set a high score.</p>'}
      </section>
    </div>
  </div>`;
  const sm = app.querySelector('[data-s="startM"]'), em = app.querySelector('[data-s="endM"]');
  if (sm) { sm.value = s.startM; em.value = s.endM; }
}

function fileRow(kind, label, accept) {
  const f = state.rec.files[kind];
  return `<div class="file-row">
    <span class="flabel">${label}</span>
    <span class="fname">${f ? esc(f.name) : '<i>none</i>'}</span>
    <label class="btn small ghost">${f ? 'Replace' : 'Add'}<input type="file" hidden accept="${accept}" data-file="${kind}"></label>
    ${f && kind !== 'score' ? `<button class="ghost small danger" data-act="remove-file" data-kind="${kind}">Remove</button>` : ''}
  </div>`;
}

async function replaceFile(kind, file) {
  const rec = state.rec;
  if (kind === 'score') {
    try { const song = await readScore(file); rec.trackNames = song.tracks.map(t => t.name); rec.settings = null; }
    catch (e) { toast('Could not read the notes file: ' + e.message, 6000); return; }
  }
  rec.files[kind] = fileRec(file);
  if (kind !== 'score') rec.settings = state.settings;
  await store.putSong(rec);
  openSong(rec.id);
}

async function toggleTest(pid, btn) {
  if (state.tests.has(pid)) {
    cancelAnimationFrame(state.tests.get(pid).raf);
    state.tests.delete(pid);
    btn.textContent = 'Test mic';
    return;
  }
  const p = players.find(x => x.id === pid);
  try {
    const an = await engine.getInput(p.deviceId || '', p.channel || 'mono');
    const det = new PitchDetector(engine.ctx.sampleRate, engine.sensitivity);
    const buf = new Float32Array(an.fftSize);
    const t = { raf: 0 };
    state.tests.set(pid, t);
    btn.textContent = 'Stop test';
    const loop = () => {
      const el = app.querySelector(`.player[data-pid="${pid}"]`);
      if (!el || !state.tests.has(pid)) { state.tests.delete(pid); return; }
      an.getFloatTimeDomainData(buf);
      const r = det.detect(buf);
      el.querySelector('.meter i').style.width = (levelOf(r.rms) * 100) + '%';
      el.querySelector('.pitch').textContent = r.freq ? midiName(freqToMidi(r.freq)) : '–';
      t.raf = requestAnimationFrame(loop);
    };
    loop();
    if (!state.devices.some(d => d.label)) { await refreshDevices(); }
  } catch (e) {
    toast('Could not open the microphone: ' + e.message, 6000);
  }
}

function setMix(mode) {
  const s = state.settings, n = state.song?.tracks.length || 0;
  const mine = new Set(players.flatMap(p => voicesOf(p.id)));
  for (let i = 0; i < n; i++) {
    if (mode === 'all') s.volumes[i] = 0.7;
    else if (mode === 'mine') s.volumes[i] = mine.size ? (mine.has(i) ? 0.8 : 0) : 0.7;
    else s.volumes[i] = mine.has(i) ? 0 : 0.7;
  }
  app.querySelectorAll('[data-vol]').forEach(el => { el.value = s.volumes[+el.dataset.vol]; });
  saveSettingsSoon();
}

// ---------------------------------------------------------------- singing
async function startSinging() {
  const { rec, song } = state, s = state.settings;
  stopTests();
  await saveSettings();
  const singers = players
    .filter(p => voicesOf(p.id).length)
    .map(p => ({ ...p, trackIndex: voicesOf(p.id) }));
  state.screen = 'sing';
  renderSing();
  const canvas = document.getElementById('stage');
  session = new Session({
    engine, song, settings: s, players: singers, canvas,
    audioBlob: rec.files.audio?.blob,
    sync: s.followRec !== false && rec.files.audio && rec.sync?.key === syncKey(rec, READER_VERSION) ? rec.sync.points : null,
    onEnd: showResults,
    onPass: (res, n) => {
      const sung = res.filter(r => !r.listen);
      if (sung.length) toast(`Pass ${n}: ` + sung.map(r => `${r.name} ${r.score}`).join(' · '));
    },
    onMeasure: m => { const el = document.getElementById('measure'); if (el) el.textContent = 'm. ' + m; },
  });
  const errs = await session.init();
  if (errs.length) toast('Microphone problem — ' + errs.join('; '), 7000);
  session.start();
  keepAwake(true);
  const pane = document.getElementById('pdfpane');
  if (pane && !pane.classList.contains('hidden')) openPdf(pane);
}

function renderSing() {
  const { rec, song } = state, s = state.settings;
  const showPdf = rec.files.pdf && s.showPdf;
  app.innerHTML = `
  <div class="screen sing">
    <div class="sing-bar">
      <button class="ghost" data-act="stop" title="Esc">■ Stop</button>
      <button class="ghost" data-act="pause" id="pause-btn" title="Space">⏸ Pause</button>
      <button class="ghost" data-act="restart" title="R">↺ Restart</button>
      <div class="sing-title">${esc(rec.title)}</div>
      <div class="measure" id="measure">m. –</div>
      <label class="tempo">Tempo <input type="range" min="40" max="130" step="5" value="${s.tempo}" data-live="rate"><output>${s.tempo}%</output></label>
      <button class="ghost" data-act="toggle-mix">🎚 Mix</button>
      ${rec.files.pdf ? '<button class="ghost" data-act="toggle-pdf">📄 Sheet</button>' : ''}
    </div>
    <div class="sing-main">
      <div class="stage">
        <canvas id="stage"></canvas>
        <div class="mixpop hidden" id="mixpop">
          ${song.tracks.map(mixRow).join('')}
          ${rec.files.audio ? `<div class="mix-row"><span class="tname">🎧 Recording</span><span class="range"></span><input type="range" min="0" max="1" step="0.05" value="${s.audioVolume}" data-s="audioVolume" data-type="num"></div>` : ''}
        </div>
      </div>
      <div class="pdfpane ${showPdf ? '' : 'hidden'}" id="pdfpane"></div>
    </div>
    <div class="overlay hidden" id="overlay"></div>
  </div>`;
}

async function showResults(results) {
  const { rec, song } = state, s = state.settings;
  const range = `${song.measures[s.startM].number}–${song.measures[s.endM].number}`;
  const sung = results.filter(r => !r.listen);
  rec.highscores ||= [];
  for (const r of sung) rec.highscores.push({ player: r.name, voice: r.voice, score: r.score, difficulty: DIFFICULTIES[s.difficulty], range, tempo: s.tempo, date: Date.now() });
  rec.highscores.sort((a, b) => b.score - a.score);
  rec.highscores = rec.highscores.slice(0, 50);
  if (sung.length) await store.putSong(rec);
  const ov = document.getElementById('overlay');
  if (!ov) return;
  const M = song.measures;
  ov.innerHTML = `<div class="results">
    <h2>${sung.length ? 'Results' : 'Finished'}</h2>
    <div class="res-grid">
      ${sung.map(r => `<div class="res-card" style="--c:${esc(r.color)}">
        <div class="res-name">${esc(r.name)}</div>
        <div class="res-voice">${esc(r.voice)}</div>
        <div class="res-score">${r.score}</div>
        <div class="res-rank">${esc(r.rank)}</div>
        <div class="res-acc">${Math.round(r.acc * 100)}% of the notes on pitch</div>
        ${r.weak.length ? `<div class="weak"><div class="weak-h">Practise these spots:</div>${r.weak.map(w => `<button class="small" data-act="loop-weak" data-from="${w.from}" data-to="${w.to}">m. ${esc(M[w.from].number)}${w.to > w.from ? '–' + esc(M[w.to].number) : ''} · ${Math.round(w.acc * 100)}%</button>`).join('')}</div>` : '<div class="weak-h">No weak spots — well done!</div>'}
      </div>`).join('') || '<p class="hint">Add a singer to get scored next time.</p>'}
    </div>
    <div class="row center">
      <button class="primary" data-act="again">↺ Sing again</button>
      <button data-act="stop">Back to the song</button>
    </div>
  </div>`;
  ov.classList.remove('hidden');
}

// ---------------------------------------------------------------- events
const actions = {
  library: () => showLibrary(),
  demo: () => addDemo().catch(e => toast('Could not load the demo: ' + e.message)),
  open: b => openSong(b.dataset.id),
  delete: async b => {
    const rec = await store.getSong(b.dataset.id);
    if (rec && confirm(`Delete “${rec.title}” and its files from this browser?`)) { await store.deleteSong(rec.id); showLibrary(); }
  },
  scan: () => startScan(),
  combine: b => {
    const pid = b.closest('.player').dataset.pid;
    const p = players.find(x => x.id === pid);
    const sel = new Set(voicesOf(pid));
    const tracks = state.song.tracks;
    const ov = document.createElement('div');
    ov.className = 'overlay';
    ov.innerHTML = `<div class="scan-box combine-box">
      <h2>Combine voice parts for ${esc(p.name)}</h2>
      <p class="hint">Scanned scores often split one voice into pieces (for example one per page). Tick every piece that belongs to the part you sing. They are played and scored as one part.</p>
      <div class="combine-list">${tracks.map((t, i) => `<label class="check"><input type="checkbox" data-combo="${i}" ${sel.has(i) ? 'checked' : ''}> <span>${esc(t.name)} <small>${spanText(t)} · ${midiName(t.range[0])}–${midiName(t.range[1])}</small></span></label>`).join('')}</div>
      <div class="row center"><button class="primary" data-act="combine-done" data-pid="${pid}">Done</button><button class="ghost" data-act="combine-cancel">Cancel</button></div>
    </div>`;
    app.appendChild(ov);
  },
  'combine-cancel': b => b.closest('.overlay').remove(),
  'combine-done': b => {
    const ov = b.closest('.overlay');
    const ids = [...ov.querySelectorAll('[data-combo]:checked')].map(el => +el.dataset.combo);
    state.settings.playerVoices[b.dataset.pid] = ids.length === 0 ? -1 : ids.length === 1 ? ids[0] : ids;
    ov.remove();
    saveSettingsSoon();
    renderSetup();
  },
  'scan-cancel': async b => {
    if (scanJob) scanJob.cancelled = true;
    b.closest('.overlay').remove();
    keepAwake(false);
    const rec = state.rec && await store.getSong(state.rec.id);
    if (rec?.scanJob) { delete rec.scanJob; delete state.rec.scanJob; await store.putSong(rec); }
  },
  'download-score': () => {
    const f = state.rec.files.score;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f.blob);
    a.download = f.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  },
  'view-pdf': () => {
    const ov = document.createElement('div');
    ov.className = 'overlay pdf-overlay';
    ov.innerHTML = '<div class="pdf-modal"><div class="pdf-modal-bar"><b>Sheet music</b><button class="ghost" data-act="close-pdf">✕ Close</button></div><div class="pdfpane" id="pdfmodal"></div></div>';
    app.appendChild(ov);
    openPdf(ov.querySelector('#pdfmodal'));
  },
  'close-pdf': b => {
    b.closest('.overlay').remove();
    if (pdfView) { pdfView.destroy(); pdfView = null; }
  },
  start: () => startSinging(),
  resync: async () => {
    const rec = state.rec;
    if (!rec) return;
    delete rec.sync; delete rec.syncFailed;
    const fresh = await store.getSong(rec.id);
    delete fresh.sync; delete fresh.syncFailed;
    fresh.settings = state.settings;
    await store.putSong(fresh);
    openSong(rec.id);
  },
  'add-player': () => {
    const n = players.length;
    const p = { id: uid(), name: `Singer ${n + 1}`, color: COLORS[n % COLORS.length], deviceId: '', channel: 'mono' };
    players.push(p);
    savePlayers();
    if (state.song) state.settings.playerVoices[p.id] = guessVoice(p, n, state.song);
    saveSettingsSoon();
    renderSetup();
  },
  'remove-player': b => {
    const pid = b.closest('.player').dataset.pid;
    players = players.filter(p => p.id !== pid);
    savePlayers();
    stopTests();
    renderSetup();
  },
  mics: async () => {
    try { await engine.requestPermission(); await refreshDevices(); renderSetup(); toast('Microphones available: ' + state.devices.length); }
    catch (e) { toast('Microphone access was refused: ' + e.message, 6000); }
  },
  test: b => toggleTest(b.closest('.player').dataset.pid, b),
  'mix-all': () => setMix('all'),
  'mix-mine': () => setMix('mine'),
  'mix-others': () => setMix('others'),
  'remove-file': async b => {
    state.rec.files[b.dataset.kind] = null;
    state.rec.settings = state.settings;
    await store.putSong(state.rec);
    openSong(state.rec.id);
  },
  stop: () => { const id = state.rec.id; openSong(id); },
  pause: () => togglePause(),
  restart: () => { if (session) { document.getElementById('overlay')?.classList.add('hidden'); session.restart(); setPauseLabel(); } },
  again: () => startSinging(),
  'loop-weak': b => {
    const s = state.settings;
    s.startM = Math.max(0, +b.dataset.from - 1);
    s.endM = Math.min(state.song.measures.length - 1, +b.dataset.to + 1);
    s.loop = true;
    teardown();
    startSinging();
    toast('Looping the section (with a measure before and after). Stop to change it.');
  },
  'toggle-mix': () => document.getElementById('mixpop')?.classList.toggle('hidden'),
  'toggle-pdf': () => {
    const p = document.getElementById('pdfpane');
    p.classList.toggle('hidden');
    state.settings.showPdf = !p.classList.contains('hidden');
    if (state.settings.showPdf && !pdfView) openPdf(p);
    if (session) requestAnimationFrame(() => session.draw(session.songTime()));
    saveSettingsSoon();
  },
};

function setPauseLabel() {
  const b = document.getElementById('pause-btn');
  if (b && session) b.textContent = session.paused ? '▶ Resume' : '⏸ Pause';
}
function togglePause() {
  if (!session || !session.running) return;
  if (session.paused) session.resume(); else session.pause();
  setPauseLabel();
}

app.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const fn = actions[b.dataset.act];
  if (fn) { e.preventDefault(); fn(b, e); }
});

app.addEventListener('submit', e => {
  if (e.target.id === 'add-form') { e.preventDefault(); addSong(e.target); }
});

function onField(e) {
  const el = e.target;
  const s = state.settings;
  if (el.dataset.s && s) {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.type === 'num') v = parseFloat(v) || 0;
    s[el.dataset.s] = v;
    if (el.dataset.s === 'startM' && s.endM < v) { s.endM = v; const em = app.querySelector('[data-s="endM"]'); if (em) em.value = v; }
    if (el.dataset.s === 'endM' && s.startM > v) { s.startM = v; const sm = app.querySelector('[data-s="startM"]'); if (sm) sm.value = v; }
    if (el.dataset.s === 'audioVolume' && session) session.setAudioVolume(v);
    const out = el.parentElement.querySelector('output');
    if (out && el.dataset.s === 'tempo') out.textContent = v + '%';
    saveSettingsSoon();
  } else if (el.dataset.vol != null && s) {
    const i = +el.dataset.vol, v = parseFloat(el.value);
    s.volumes[i] = v;
    if (session) session.setTrackVolume(i, v);
    saveSettingsSoon();
  } else if (el.dataset.live === 'rate' && session) {
    const v = parseFloat(el.value);
    el.parentElement.querySelector('output').textContent = v + '%';
    if (e.type === 'change' || e.type === 'input') session.setRate(v / 100);
  } else if (el.dataset.pf && e.type === 'change' || (el.dataset.pf === 'name' && e.type === 'input')) {
    const pid = el.closest('.player').dataset.pid;
    const p = players.find(x => x.id === pid);
    if (!p) return;
    const f = el.dataset.pf;
    if (f === 'voice') {
      if (el.value === 'combo') return;
      const v = parseInt(el.value);
      s.playerVoices[pid] = v;
      if (v >= 0) p.lastVoice = state.song.tracks[v].name;
      saveSettingsSoon();
    } else {
      p[f] = el.value;
      if (f === 'deviceId' || f === 'channel') {
        const t = state.tests.get(pid);
        if (t) { cancelAnimationFrame(t.raf); state.tests.delete(pid); el.closest('.player').querySelector('[data-act="test"]').textContent = 'Test mic'; }
      }
    }
    savePlayers();
  } else if (el.dataset.file != null && e.type === 'change' && el.files[0]) {
    replaceFile(el.dataset.file, el.files[0]);
  } else if (el.dataset.title != null && e.type === 'change') {
    state.rec.title = el.value.trim() || state.rec.title;
    saveSettings();
    const h = app.querySelector('.screen-bar h1');
    if (h) h.textContent = state.rec.title;
  } else if (el.dataset.sens != null && e.type === 'change') {
    stopTests();
    engine.setSensitivity(+el.value);
    app.querySelectorAll('[data-act="test"]').forEach(b => { b.textContent = 'Test mic'; });
  } else if (el.dataset.aec != null && e.type === 'change') {
    stopTests();
    engine.setEchoCancellation(el.checked);
    app.querySelectorAll('[data-act="test"]').forEach(b => { b.textContent = 'Test mic'; });
  }
}
app.addEventListener('input', onField);
app.addEventListener('change', onField);

document.addEventListener('keydown', e => {
  if (state.screen !== 'sing' || !session) return;
  if (e.target.matches('input[type="number"], input:not([type]), select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); togglePause(); }
  else if (e.key === 'Escape') actions.stop();
  else if (e.key === 'r' || e.key === 'R') actions.restart();
});

// ---------------------------------------------------------------- scanning sheet music (Audiveris server)
let scanJob = null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STEP_TEXT = {
  LOAD: 'loading the page', BINARY: 'finding the staves', SCALE: 'finding the staves', GRID: 'finding the staves',
  HEADERS: 'reading clefs and keys', STEM_SEEDS: 'finding the notes', BEAMS: 'finding the notes', LEDGERS: 'finding the notes',
  HEADS: 'finding the notes', STEMS: 'finding the notes', REDUCTION: 'finding the notes', CUE_BEAMS: 'finding the notes',
  TEXTS: 'reading the lyrics', MEASURES: 'working out the measures', CHORDS: 'working out the rhythm', CURVES: 'working out the rhythm',
  SYMBOLS: 'working out the rhythm', LINKS: 'working out the rhythm', RHYTHMS: 'working out the rhythm', PAGE: 'finishing the page',
};
const mmss = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

async function startScan() {
  const rec = state.rec;
  const src = rec?.files.pdf;
  if (!src) return;
  // A scan of this song that is still running on the server (app was closed or the phone locked)?
  const pending = rec.scanJob && Date.now() - rec.scanJob.at < 55 * 60e3 ? rec.scanJob.id : null;
  if (!pending && rec.files.score && !confirm('Replace the current notes with a new scan of the sheet music?')) return;
  if (scanJob) scanJob.cancelled = true;
  const job = (scanJob = { cancelled: false, recId: rec.id });
  keepAwake(true);
  const setScanJob = async value => {
    const fresh = await store.getSong(rec.id);
    if (!fresh) return;
    if (value) fresh.scanJob = value; else delete fresh.scanJob;
    await store.putSong(fresh);
    if (state.rec?.id === rec.id) { if (value) state.rec.scanJob = value; else delete state.rec.scanJob; }
  };
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="scan-box">
    <h2>🔍 Scanning the sheet music</h2>
    <div class="scan-bar"><i></i></div>
    <p class="scan-status">Connecting to the scan server…</p>
    <p class="hint scan-detail"></p>
    <div class="row center"><button class="ghost" data-act="scan-cancel">Cancel</button></div>
  </div>`;
  app.appendChild(ov);
  const set = (s, d = '') => { ov.querySelector('.scan-status').textContent = s; ov.querySelector('.scan-detail').textContent = d; };
  const fail = msg => {
    set('Scanning did not work', msg);
    ov.querySelector('.scan-bar').classList.add('stopped');
    ov.querySelector('[data-act="scan-cancel"]').textContent = 'Close';
  };
  try {
    const t0 = Date.now();
    let info = null;
    for (;;) {
      if (job.cancelled) return;
      try {
        const r = await fetch(SCAN_SERVER + '/', { cache: 'no-store' });
        info = r.ok ? await r.json().catch(() => null) : null;
        if (info?.ok) break;
      } catch { /* still starting */ }
      if (Date.now() - t0 > 8 * 60e3) throw new Error('The scan server did not answer. Please try again in a few minutes.');
      set('Waking up the scan server…', `It goes to sleep when nobody uses it; waking up can take a few minutes. (${mmss(Math.round((Date.now() - t0) / 1000))})`);
      await sleep(5000);
    }
    if (job.cancelled) return;
    let id = null;
    if (pending) {
      const r = await fetch(`${SCAN_SERVER}/jobs/${pending}`, { cache: 'no-store' }).catch(() => null);
      const st = r && r.ok ? await r.json().catch(() => null) : null;
      if (st && st.status !== 'error') id = pending;
      else await setScanJob(null);
    }
    if (!id) {
    // Cost guard: show this month's free scan time and ask before starting.
    const u = info.usage || {};
    if (!u.ok) throw new Error('Scanning is paused because the server could not check its monthly usage (this protects you against costs).');
    const left = u.cap_min - u.used_min;
    if (left < 20) throw new Error(`This month's free scan time is used up (${u.used_min} of ${u.cap_min} minutes). Scanning is paused until next month, so no costs are made.`);
    ov.querySelector('.scan-bar').classList.add('idle');
    set('Ready to scan', `Free scan time this month: ${u.used_min} of ${u.cap_min} minutes used. A scan takes about 2 minutes per page. It runs on your Google Cloud free tier, and the server stops scanning before the free limit is reached, so this costs nothing.`);
    const go = await new Promise(res => {
      const row = ov.querySelector('.row');
      const b = document.createElement('button');
      b.className = 'primary';
      b.textContent = 'Start scan';
      b.onclick = () => { b.remove(); res(true); };
      row.prepend(b);
      const iv = setInterval(() => { if (job.cancelled) { clearInterval(iv); res(false); } }, 300);
    });
    if (!go || job.cancelled) return;
    ov.querySelector('.scan-bar').classList.remove('idle');
    set('Uploading the sheet music…');
    const fd = new FormData();
    const ext = (src.name.match(/\.[a-z0-9]+$/i) || ['.pdf'])[0].toLowerCase();
    fd.append('file', src.blob, 'score' + ext);
    const up = await fetch(SCAN_SERVER + '/scan', { method: 'POST', body: fd });
    if (!up.ok) throw new Error((await up.json().catch(() => ({}))).detail || `Upload failed (${up.status}).`);
    id = (await up.json()).job;
    await setScanJob({ id, at: Date.now() });
    }
    // Keep one request open while the scan runs: Cloud Run only gives the server CPU during requests.
    const hold = () => { if (!job.cancelled && !job.done) fetch(`${SCAN_SERVER}/jobs/${id}/wait`, { cache: 'no-store' }).then(r => r.json()).then(r => { if (r.status === 'timeout') hold(); }).catch(() => setTimeout(hold, 3000)); };
    hold();
    let misses = 0;
    for (;;) {
      await sleep(2000);
      if (job.cancelled) return;
      let s;
      try {
        const r = await fetch(`${SCAN_SERVER}/jobs/${id}`, { cache: 'no-store' });
        if (r.status === 404) throw new Error('The scan server restarted during the scan. Please try again.');
        s = await r.json();
        misses = 0;
      } catch (e) {
        if (/restarted/.test(e.message) || ++misses > 15) throw e;
        continue;
      }
      if (s.status === 'queued') set('Waiting in line…', s.ahead ? `${s.ahead} other scan(s) first.` : '');
      else if (s.status === 'running' && s.phase === 'checking') set(`Checking the pages… ${mmss(s.elapsed)}`, s.sheet ? `Looking for music staves on page ${s.sheet}.` : '');
      else if (s.status === 'running') set(`Reading the notes… ${mmss(s.elapsed)}`, [s.sheet ? `Page ${s.sheet}${s.pages ? ' of ' + s.pages.total : ''}` : '', STEP_TEXT[s.step] || ''].filter(Boolean).join(': ') + (s.pages?.skipped?.length ? ` · Skipping page ${s.pages.skipped.join(', ')} (no music)` : '') + ' · About 2 minutes per page. Keep this screen open: the scan pauses while the app is closed and continues when you open the song again.');
      else if (s.status === 'error') throw new Error(s.error || 'Scanning failed.');
      else if (s.status === 'done') {
        job.done = true;
        set('Done! Loading the notes…');
        const res = await fetch(`${SCAN_SERVER}/jobs/${id}/result`);
        if (!res.ok) throw new Error('Could not download the result.');
        const name = src.name.replace(/\.[^.]+$/, '') + ' (scanned).musicxml';
        const file = new File([await res.blob()], name, { type: 'application/vnd.recordare.musicxml+xml' });
        const song = await readScore(file);
        const fresh = await store.getSong(rec.id);
        fresh.files.score = fileRec(file);
        fresh.trackNames = song.tracks.map(t => t.name);
        fresh.settings = null;
        delete fresh.scanJob;
        await store.putSong(fresh);
        if (job.cancelled) return;
        ov.remove();
        if (state.rec?.id === rec.id && state.screen === 'setup') await openSong(rec.id);
        const skipped = s.info?.pages?.skipped?.length ? ` Skipped page ${s.info.pages.skipped.join(', ')} (no music).` : '';
        const frag = song.tracks.length > 6 ? ' The voices came out in pieces: use ⊕ Combine next to a singer to join the pieces of one part.' : '';
        toast(`Found ${song.tracks.length} voice part(s) and ${song.measures.length} measures.${skipped}${frag} Scanning is never perfect: compare with the sheet music. The tempo isn't read from the page: set it under Practice → Timing & sync if needed.`, 10000);
        return;
      }
    }
  } catch (e) {
    if (!job.cancelled) { fail(e.message); await setScanJob(null).catch(() => {}); }
  } finally {
    job.done = true;
    if (state.screen !== 'sing') keepAwake(false);
    if (scanJob === job) scanJob = null;
  }
}

if ('serviceWorker' in navigator && !['localhost', '127.0.0.1'].includes(location.hostname)) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  // A new version was installed: reload once so it is used right away (but never in the middle of singing).
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    const reload = () => { if (state.screen === 'sing' || scanJob) return setTimeout(reload, 5000); reloading = true; location.reload(); };
    reload();
  });
}

showLibrary();
