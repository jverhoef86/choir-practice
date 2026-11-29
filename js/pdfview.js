// Sheet-music viewer built on pdf.js (works on Android too, where PDFs can't be shown in an iframe).
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';
let lib = null;

export async function loadLib() {
  if (!lib) {
    lib = await import(PDFJS + 'pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
  }
  return lib;
}

export class PdfView {
  constructor(container) {
    this.el = container;
    this.zoom = 1;
    this.pages = [];
    this.el.innerHTML = `<div class="pdf-tools"><button class="ghost small" data-z="-1" title="Zoom out">−</button><span class="pdf-zoom">100%</span><button class="ghost small" data-z="1" title="Zoom in">+</button><span class="pdf-info"></span></div><div class="pdf-pages"><p class="hint pdf-msg">Loading sheet music…</p></div>`;
    this.pagesEl = this.el.querySelector('.pdf-pages');
    this.el.querySelector('.pdf-tools').addEventListener('click', e => {
      const b = e.target.closest('[data-z]');
      if (b) this.setZoom(this.zoom * (b.dataset.z === '1' ? 1.25 : 0.8));
    });
    this.ro = new ResizeObserver(() => { if (Math.abs(this.el.clientWidth - (this.lastW || 0)) > 30) this.layout(); });
    this.ro.observe(this.el);
  }

  async open(blob) {
    if ((blob.type || '').startsWith('image/')) {
      this.imgUrl = URL.createObjectURL(blob);
      this.el.querySelector('.pdf-info').textContent = 'photo';
      this.pagesEl.innerHTML = '';
      this.img = document.createElement('img');
      this.img.className = 'pdf-img';
      this.img.src = this.imgUrl;
      this.pagesEl.appendChild(this.img);
      this.layout();
      return;
    }
    try {
      const pdfjs = await loadLib();
      this.doc = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
      this.el.querySelector('.pdf-info').textContent = `${this.doc.numPages} page${this.doc.numPages > 1 ? 's' : ''}`;
      this.pagesEl.innerHTML = '';
      this.io = new IntersectionObserver(entries => entries.forEach(en => { if (en.isIntersecting) this.render(+en.target.dataset.n); }), { root: this.pagesEl, rootMargin: '600px 0px' });
      for (let n = 1; n <= this.doc.numPages; n++) {
        const page = await this.doc.getPage(n);
        const vp = page.getViewport({ scale: 1 });
        const wrap = document.createElement('div');
        wrap.className = 'pdf-page';
        wrap.dataset.n = n;
        wrap.appendChild(document.createElement('canvas'));
        this.pagesEl.appendChild(wrap);
        this.pages.push({ page, w: vp.width, h: vp.height, wrap, scale: 0 });
        this.io.observe(wrap);
      }
      this.layout();
    } catch (e) {
      this.pagesEl.innerHTML = `<p class="hint pdf-msg">Could not show the PDF (${e.message}). The viewer needs an internet connection the first time.</p>`;
    }
  }

  setZoom(z) {
    this.zoom = Math.max(0.5, Math.min(4, z));
    this.el.querySelector('.pdf-zoom').textContent = Math.round(this.zoom * 100) + '%';
    this.layout();
  }

  layout() {
    this.lastW = this.el.clientWidth;
    if (this.img) { this.img.style.width = (this.zoom * 100) + '%'; return; }
    const avail = Math.max(200, this.pagesEl.clientWidth - 20);
    for (const p of this.pages) {
      const cssW = avail * this.zoom;
      p.cssScale = cssW / p.w;
      p.wrap.style.width = cssW + 'px';
      p.wrap.style.height = p.h * p.cssScale + 'px';
      p.scale = 0; // re-render when visible
      const r = p.wrap.getBoundingClientRect(), root = this.pagesEl.getBoundingClientRect();
      if (r.bottom > root.top - 600 && r.top < root.bottom + 600) this.render(+p.wrap.dataset.n);
    }
  }

  async render(n) {
    const p = this.pages[n - 1];
    if (!p || !p.cssScale) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = p.cssScale * dpr;
    if (p.scale === scale || p.rendering) return;
    p.rendering = true;
    try {
      const vp = p.page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      await p.page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      p.wrap.replaceChildren(canvas);
      p.scale = scale;
    } finally {
      p.rendering = false;
    }
  }

  destroy() {
    this.ro.disconnect();
    this.io?.disconnect();
    this.doc?.destroy();
    if (this.imgUrl) URL.revokeObjectURL(this.imgUrl);
  }
}
