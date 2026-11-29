// Lyrics from the PDF's own text. Sheet music made on a computer (Finale, Sibelius, MuseScore…) has
// the words in the PDF as real text, which is exact — reading them from a picture (OCR) misses some.
// The scan says where every note sits on the page; the words under each staff are put on the
// nearest notes. Scanned paper (a PDF that is only pictures) has no text, so nothing changes there.
import { loadLib } from './pdfview.js';

export const PDF_LYRICS_VERSION = 1;

const kids = (el, name) => (el ? [...el.children].filter(c => c.nodeName === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;
const num = (el, d = 0) => { const v = parseFloat(el?.textContent); return Number.isFinite(v) ? v : d; };
const norm = s => (s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// Where every note is, in MusicXML "tenths" from the top-left of its page.
function readLayout(root) {
  const defs = kid(root, 'defaults');
  const pl = kid(defs, 'page-layout');
  const margins = kid(pl, 'page-margins');
  const page = { w: num(kid(pl, 'page-width'), 1700), h: num(kid(pl, 'page-height'), 2200), top: num(kid(margins, 'top-margin'), 80) };
  const dSys = kid(defs, 'system-layout');
  let sysDist = num(kid(dSys, 'system-distance'), 120), topDist = num(kid(dSys, 'top-system-distance'), 120), left = 0;
  const parts = kids(root, 'part').map(p => ({ measures: kids(p, 'measure'), staves: 1, dist: [65, 65] }));
  const count = Math.min(...parts.map(p => p.measures.length));
  const notes = [];
  let pageNo = -1, sysTop = 0, sysBottom = 0, x0 = 0, sysNo = -1;
  for (let i = 0; i < count; i++) {
    const ms = parts.map(p => p.measures[i]);
    const prints = ms.map(m => kid(m, 'print'));
    const newPage = i === 0 || prints.some(pr => pr?.getAttribute('new-page') === 'yes');
    const newSys = newPage || prints.some(pr => pr?.getAttribute('new-system') === 'yes');
    for (const [k, pr] of prints.entries()) {
      const sl = kid(pr, 'system-layout');
      if (sl) {
        left = num(kid(kid(sl, 'system-margins'), 'left-margin'), left);
        sysDist = num(kid(sl, 'system-distance'), sysDist);
        topDist = num(kid(sl, 'top-system-distance'), topDist);
      }
      for (const st of kids(pr, 'staff-layout')) {
        const n = (parseInt(st.getAttribute('number')) || 1) - 1;
        parts[k].dist[n] = num(kid(st, 'staff-distance'), parts[k].dist[n]);
      }
      for (const a of kids(ms[k], 'attributes')) if (kid(a, 'staves')) parts[k].staves = num(kid(a, 'staves'), 1);
    }
    const present = parts.map((p, k) => ms[k].hasAttribute('width'));
    if (newSys) {
      if (newPage) { pageNo++; sysTop = page.top + topDist; } else sysTop = sysBottom + sysDist;
      sysNo++;
      let y = sysTop, first = true;
      parts.forEach((p, k) => {
        if (!present[k]) return;
        if (!first) y += p.dist[0];
        first = false;
        p.top = y;
        y += 40;
        for (let s = 1; s < p.staves; s++) y += (p.dist[s] ?? 65) + 40;
      });
      sysBottom = y;
      x0 = left;
    }
    const wm = ms.find(m => m.hasAttribute('width'));
    const width = wm ? parseFloat(wm.getAttribute('width')) || 0 : 0;
    parts.forEach((p, k) => {
      if (!present[k] || p.staves > 1) return; // piano staves: no words
      for (const el of kids(ms[k], 'note')) {
        if (kid(el, 'chord') || kid(el, 'grace') || kid(el, 'cue') || kid(el, 'rest') || !kid(el, 'pitch')) continue;
        if (!el.hasAttribute('default-x')) continue;
        const tieStop = kids(el, 'tie').some(t => t.getAttribute('type') === 'stop');
        const ly = kids(el, 'lyric').find(l => (l.getAttribute('number') || '1') === '1') || null;
        notes.push({
          el, part: k, page: pageNo, sys: sysNo, x: x0 + parseFloat(el.getAttribute('default-x')) + 6, top: p.top,
          ly, ocr: ly ? norm(kids(ly, 'text').map(t => t.textContent).join('')) : '', ly_dy: ly ? -parseFloat(ly.getAttribute('default-y') || -80) : null, tieStop,
        });
      }
    });
    x0 += width;
  }
  return { page, notes, pages: pageNo + 1 };
}

// The words on a PDF page, split into syllables: { t, x (centre), y (baseline from top), font, hyphenBefore, hyphenAfter }.
async function pageSyllables(pdfPage) {
  const [vx0, , , vy1] = pdfPage.view;
  const tc = await pdfPage.getTextContent();
  const toks = [];
  for (const it of tc.items) {
    const s = it.str;
    if (!s || !s.trim() || Math.abs(it.transform[1]) > 1e-3) continue; // rotated text isn't lyrics
    const x = it.transform[4] - vx0, y = vy1 - it.transform[5], w = it.width || 0, L = s.length;
    // split "van het" and "won-der" into syllables, positioned by their share of the item's width
    const re = /[^\s\-–_]+|[-–]/g;
    let m;
    while ((m = re.exec(s))) {
      const a = x + w * (m.index / L), b = x + w * ((m.index + m[0].length) / L);
      toks.push({ s: m[0], x: (a + b) / 2, y, font: it.fontName });
    }
  }
  // hyphens connect syllables of one word
  toks.sort((p, q) => (Math.abs(p.y - q.y) > 3 ? p.y - q.y : p.x - q.x));
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.s === '-' || tk.s === '–') { const prev = out[out.length - 1]; if (prev && Math.abs(prev.y - tk.y) < 4) prev.hyphenAfter = true; continue; }
    const prev = out[out.length - 1];
    out.push({ t: tk.s, n: norm(tk.s), x: tk.x, y: tk.y, font: tk.font, hyphenBefore: !!(prev && prev.hyphenAfter && Math.abs(prev.y - tk.y) < 4) });
  }
  return out.filter(s => s.n);
}

// Least-squares line v = a*u + b
function fitLine(pairs) {
  const n = pairs.length;
  let su = 0, sv = 0, suu = 0, suv = 0;
  for (const [u, v] of pairs) { su += u; sv += v; suu += u * u; suv += u * v; }
  const den = n * suu - su * su;
  if (n < 3 || Math.abs(den) < 1e-9) return null;
  const a = (n * suv - su * sv) / den;
  return { a, b: (sv - a * su) / n };
}

// Match the notes of one scanned page to the words of one PDF page, using the words the scan did read.
function matchPage(notes, syls, layoutPage, pdfW, pdfH) {
  const anchorsOf = (fx, fy, tolX, tolY) => {
    const used = new Set(), pairs = [];
    for (const n of notes) {
      if (!n.ocr || n.ocr.length < 2) continue;
      const px = fx(n.x), py = fy(n.top + (n.ly_dy ?? 85));
      let best = null, bd = Infinity;
      for (const s of syls) {
        if (s.n !== n.ocr || used.has(s)) continue;
        const dx = Math.abs(s.x - px), dy = Math.abs(s.y - py);
        if (dx < tolX && dy < tolY && dx + dy < bd) { bd = dx + dy; best = s; }
      }
      if (best) { used.add(best); pairs.push([n, best]); }
    }
    return pairs;
  };
  const sx = pdfW / layoutPage.w, sy = pdfH / layoutPage.h;
  let fx = x => x * sx, fy = y => y * sy, pairs = anchorsOf(fx, fy, 60, 40);
  for (const [tx, ty] of [[25, 15], [10, 7]]) {
    const lx = fitLine(pairs.map(([n, s]) => [n.x, s.x])), lyF = fitLine(pairs.map(([n, s]) => [n.top + (n.ly_dy ?? 85), s.y]));
    if (!lx || !lyF) return null;
    fx = x => lx.a * x + lx.b; fy = y => lyF.a * y + lyF.b;
    pairs = anchorsOf(fx, fy, tx, ty);
  }
  return pairs.length >= 3 ? { fx, fy, anchors: pairs.length, fonts: new Set(pairs.map(([, s]) => s.font)) } : null;
}

// Returns { xml, filled, fixed } or null when the PDF has no usable text.
export async function lyricsFromPdf(xmlText, pdfBlob) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return null;
  const root = doc.documentElement;
  if (![...root.getElementsByTagName('software')].some(s => /audiveris/i.test(s.textContent))) return null;
  const L = readLayout(root);
  if (!L.notes.length) return null;
  const pdfjs = await loadLib();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await pdfBlob.arrayBuffer()) }).promise;
  const pdfPages = [];
  let anyText = false;
  for (let i = 1; i <= pdf.numPages; i++) {
    const pg = await pdf.getPage(i);
    const syls = await pageSyllables(pg);
    if (syls.length > 10) anyText = true;
    pdfPages.push({ syls, w: pg.view[2] - pg.view[0], h: pg.view[3] - pg.view[1] });
  }
  if (!anyText) return null; // pictures only

  // global lyric depth under the staff, for notes whose words the scan missed entirely
  const dyAll = median(L.notes.filter(n => n.ly_dy != null).map(n => n.ly_dy)) || 85;
  let filled = 0, fixed = 0, lastPdf = -1;
  for (let p = 0; p < L.pages; p++) {
    const notes = L.notes.filter(n => n.page === p);
    // which PDF page is this scanned page? (pages without music are skipped by the scan)
    let best = null;
    for (let q = lastPdf + 1; q < pdfPages.length; q++) {
      const m = matchPage(notes, pdfPages[q].syls, L.page, pdfPages[q].w, pdfPages[q].h);
      if (m && (!best || m.anchors > best.m.anchors)) best = { q, m };
    }
    if (!best) continue;
    lastPdf = best.q;
    const { fx, fy, fonts } = best.m;
    // only text in the fonts the lyrics use (music symbols are often text in a music font)
    const syls = pdfPages[best.q].syls.filter(s => fonts.has(s.font));
    // words under each staff of each system, put on the nearest notes
    const groups = new Map();
    for (const n of notes) { const k = n.sys + '|' + n.part; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(n); }
    const plan = [];
    let agree = 0, differ = 0;
    for (const g of groups.values()) {
      const top = g[0].top;
      const dy = median(g.filter(n => n.ly_dy != null).map(n => n.ly_dy)) || dyAll;
      const yWant = fy(top + dy);
      // the staff below this one (in the same system) limits how far down its words can be
      const below = notes.filter(n => n.sys === g[0].sys && n.top > top + 1).map(n => n.top);
      const yMax = below.length ? fy(Math.min(...below)) : yWant + 40;
      const yMin = fy(top + 40);
      const cand = syls.filter(s => s.y > yMin && s.y < yMax);
      if (!cand.length) continue;
      // the line of words nearest to where the lyrics should be
      const lineY = cand.reduce((b, s) => (Math.abs(s.y - yWant) < Math.abs(b - yWant) ? s.y : b), Infinity);
      if (Math.abs(lineY - yWant) > Math.max(12, (yMax - yMin) / 2)) continue;
      const line = cand.filter(s => Math.abs(s.y - lineY) < 3).sort((a, b) => a.x - b.x);
      const xs = g.filter(n => !n.tieStop).map(n => fx(n.x)).sort((a, b) => a - b);
      const gaps = xs.slice(1).map((v, i) => v - xs[i]).filter(v => v > 1);
      const tol = Math.max(5, Math.min(14, 0.6 * (median(gaps) || 20)));
      const cands = [];
      for (const s of line) for (const n of g) {
        if (n.tieStop) continue;
        const d = Math.abs(fx(n.x) - s.x);
        if (d < tol) cands.push([d, s, n]);
      }
      cands.sort((a, b) => a[0] - b[0]);
      const usedS = new Set(), usedN = new Set(), mine = [];
      let ga = 0, gd = 0;
      for (const [, s, n] of cands) {
        if (usedS.has(s) || usedN.has(n)) continue;
        usedS.add(s); usedN.add(n);
        if (n.ocr) { if (n.ocr === s.n) ga++; else gd++; }
        if (n.ocr === s.n) continue;
        // a word the scan read that is printed right there is kept (the match may be off by a note)
        if (n.ocr && line.some(o => o.n === n.ocr && Math.abs(o.x - fx(n.x)) < 3 * tol)) continue;
        mine.push([n, s]);
      }
      agree += ga; differ += gd;
      // this staff's words: only when what the scan read here mostly agrees (else it's another line)
      if (gd >= 2 && ga < gd) continue;
      plan.push(...mine);
    }
    // only trust the page when the words the scan did read mostly agree with the PDF
    if (agree + differ >= 3 && agree < 0.6 * (agree + differ)) continue;
    for (const [n, s] of plan) {
      const syllabic = s.hyphenBefore ? (s.hyphenAfter ? 'middle' : 'end') : s.hyphenAfter ? 'begin' : 'single';
      let ly = n.ly;
      if (ly) { for (const c of [...ly.children]) if (c.nodeName === 'text' || c.nodeName === 'syllabic' || c.nodeName === 'elision') ly.removeChild(c); fixed++; }
      else {
        ly = doc.createElement('lyric');
        ly.setAttribute('number', '1');
        ly.setAttribute('placement', 'below');
        // MusicXML wants <lyric> after notations/dynamics etc.; before <play>/<listen> if present
        const after = kids(n.el, 'play')[0] || kids(n.el, 'listen')[0] || null;
        n.el.insertBefore(ly, after);
        filled++;
      }
      const sy = doc.createElement('syllabic'); sy.textContent = syllabic;
      const tx = doc.createElement('text'); tx.textContent = s.t;
      ly.insertBefore(tx, ly.firstChild);
      ly.insertBefore(sy, tx);
    }
  }
  if (!filled && !fixed) return { xml: xmlText, filled: 0, fixed: 0 };
  return { xml: new XMLSerializer().serializeToString(doc), filled, fixed };
}
