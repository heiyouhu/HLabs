// Per-turn attachments and read-only citations from existing history.
(function () {
  'use strict';
  const t = (...args) => window.HLabsUtils.t(...args);
  const MAX_KB_REFS_DISPLAY = 50;
  /** Inject a vendor script on first use (CSP allows same-origin only). */
  function ensureScriptLoaded(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(t('app.kbLibLoadFailed'))), {
          once: true,
        });
        return;
      }
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.addEventListener(
        'load',
        () => {
          script.dataset.loaded = '1';
          resolve();
        },
        { once: true }
      );
      script.addEventListener('error', () => reject(new Error(t('app.kbLibLoadFailed'))), {
        once: true,
      });
      document.head.appendChild(script);
    });
  }

  /** Client-side text extraction: pdf.js → mammoth → plain file.text(). */
  async function extractText(file) {
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
      await ensureScriptLoaded('/vendor/pdf.min.js?v=1');
      const lib = window.pdfjsLib;
      if (!lib) throw new Error(t('app.kbLibLoadFailed'));
      lib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js?v=1';
      const data = new Uint8Array(await file.arrayBuffer());
      // pdf.js 3.11.174 is in CVE-2024-4367's range (fixed in 4.2.67). The CSP
      // (`script-src 'self'`, no 'unsafe-eval') already blocks the eval primitive
      // the attack needs; this flag is the second lock and costs nothing.
      //
      // cMapUrl / standardFontDataUrl matter for CJK: a PDF whose fonts are not
      // embedded carries an Adobe CMap reference instead, and without the cmaps
      // directory every glyph extracts as a blank/tofu box. For a Chinese-first
      // product that made whole documents unsearchable.
      const pdf = await lib.getDocument({
        data,
        isEvalSupported: false,
        cMapUrl: '/vendor/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/vendor/standard_fonts/',
      }).promise;
      const parts = [];
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        parts.push(content.items.map((item) => item.str || '').join(' '));
      }
      try {
        await pdf.destroy();
      } catch {
        /* ignore */
      }
      return parts.join('\n\n');
    }
    if (/\.docx$/i.test(file.name) || /wordprocessingml/i.test(file.type || '')) {
      await ensureScriptLoaded('/vendor/mammoth.browser.min.js?v=2');
      if (!window.mammoth) throw new Error(t('app.kbLibLoadFailed'));
      const result = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return result?.value || '';
    }
    return file.text();
  }

  function buildKbRefsElement(refs, trimmed) {
    const details = document.createElement('details');
    details.className = 'thinking-block kb-refs';
    details.innerHTML = `
      <summary>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
        <span class="thinking-label">${window.HLabsUtils.t('app.kbSources')}</span>
        <span class="thinking-toggle">▼</span>
      </summary>
      <div class="thinking-content kb-refs-content"></div>`;
    const body = details.querySelector('.kb-refs-content');
    const list = Array.isArray(refs) ? refs.slice(0, MAX_KB_REFS_DISPLAY) : [];
    for (const ref of list) {
      const row = document.createElement('div');
      row.className = 'kb-ref-row';
      const parts = [ref.name || '?'];
      if (ref.method === 'full') {
        // A whole document has no chunk number; say so, and say when it did not
        // all fit — presenting a truncated document as "全文" would be the one
        // misleading label this mode must never show.
        parts.push(window.HLabsUtils.t('app.kbRefFull'));
        if (ref.truncated) parts.push(window.HLabsUtils.t('app.kbRefTruncated'));
      } else {
        if (Number.isFinite(ref.ord)) parts.push(`#${Number(ref.ord) + 1}`);
        if (ref.method === 'vector' || ref.method === 'hybrid') {
          if (Number.isFinite(ref.score)) parts.push(ref.score.toFixed(2));
        } else {
          // BM25 命中不带可比分数，标注检索方式让用户知道本次走的是关键词
          parts.push(window.HLabsUtils.t('app.kbRefKeyword'));
        }
      }
      row.textContent = parts.join(' · ');
      body.appendChild(row);
    }
    if (trimmed && (Number(trimmed.truncated) > 0 || Number(trimmed.dropped) > 0)) {
      const note = document.createElement('div');
      note.className = 'kb-ref-row kb-ref-trimmed';
      note.textContent = window.HLabsUtils.t('app.kbRefTrimmedNote', {
        truncated: Number(trimmed.truncated) || 0,
        dropped: Number(trimmed.dropped) || 0,
      });
      body.appendChild(note);
    }
    return details;
  }
  window.HLabsAttachments = { extractText, buildKbRefsElement };
})();
