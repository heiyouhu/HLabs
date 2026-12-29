(function () {
  'use strict';

  function create({ openSearchResultsDrawer }) {
    const {
      t,
      escapeHtml,
      escapeAttr,
      safeExternalUrl,
      hostFromUrl,
      textToProcessBullets,
      formatProcessDuration,
    } = window.HLabsUtils;

    function completedProcessLabel(hasThinking, hasSearch, durationMs, researchMeta) {
      const duration = formatProcessDuration(durationMs);
      if (duration && !researchMeta) return t('app.elapsed', { duration });
      let prefix;
      if (researchMeta && (researchMeta.rounds > 0 || researchMeta.sources > 0)) {
        prefix = t('app.researchDoneWith', {
          rounds: researchMeta.rounds || 0,
          n: researchMeta.sources || 0,
        });
      } else {
        prefix = hasThinking
          ? t('app.thought')
          : hasSearch
            ? t('app.searched')
            : t('app.processDone');
      }
      return duration ? `${prefix}${t('app.processDuration', { duration })}` : prefix;
    }

    function createProcessTimelineElement(label = t('app.processing')) {
      const timeline = document.createElement('details');
      timeline.className = 'process-timeline';
      timeline.open = true;
      timeline.innerHTML = `
        <summary>
          <svg class="process-timeline-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="2.2" />
            <ellipse cx="12" cy="12" rx="9" ry="4.2" />
            <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(60 12 12)" />
            <ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(120 12 12)" />
          </svg>
          <span class="process-timeline-label"></span>
          <svg class="process-timeline-toggle" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </summary>
        <div class="process-timeline-body"></div>`;
      setProcessTimelineLabel(timeline, label);
      return timeline;
    }

    function setProcessTimelineLabel(timeline, label) {
      const element = timeline?.querySelector('.process-timeline-label');
      if (element) element.textContent = label;
    }

    /** Append process steps in chronological order (after status bar if present). */
    function appendProcessStep(body, el, options = {}) {
      if (!body || !el) return;
      if (options.beforeSelector) {
        const anchor = body.querySelector(options.beforeSelector);
        if (anchor) {
          body.insertBefore(el, anchor);
          return;
        }
      }
      // Keep live status bar at the end while running; otherwise append.
      const status = body.querySelector('.process-status');
      if (status && options.beforeStatus !== false && body.contains(status)) {
        body.insertBefore(el, status);
      } else {
        body.appendChild(el);
      }
    }

    function fillProcessTextContent(container, text) {
      if (!container) return;
      container.innerHTML = '';
      const bullets = textToProcessBullets(text);
      if (bullets.length > 1) {
        const ul = document.createElement('ul');
        ul.className = 'process-thought-list';
        for (const line of bullets) {
          const li = document.createElement('li');
          li.textContent = line;
          ul.appendChild(li);
        }
        container.appendChild(ul);
      } else {
        const div = document.createElement('div');
        div.className = 'process-step-text';
        div.textContent = text || '';
        container.appendChild(div);
      }
    }

    function addProcessThought(body, text) {
      if (!body) return null;
      let step = body.querySelector('.process-thought');
      if (!step) {
        step = document.createElement('div');
        step.className = 'process-step process-thought';
        step.innerHTML = '<div class="process-step-inner"></div>';
        // Thought often arrives after search — append in timeline order
        appendProcessStep(body, step);
      }
      const content = step.querySelector('.process-step-inner') || step;
      fillProcessTextContent(content, text);
      return step;
    }

    function updateProcessAnalysis(body, analysisText) {
      if (!body) return;
      const text = String(analysisText || '').trim();
      if (!text || /规划步骤异常|推理失败|fetch failed/i.test(text)) return;
      let step = body.querySelector('.process-analysis');
      if (!step) {
        step = document.createElement('div');
        step.className = 'process-step process-analysis';
        step.innerHTML =
          '<div class="process-step-inner"><div class="process-step-text"></div></div>';
        const search = body.querySelector('.process-search-count');
        const browse = body.querySelector('.process-browse');
        if (search) search.after(step);
        else if (browse) body.insertBefore(step, browse);
        else appendProcessStep(body, step);
      }
      const inner = step.querySelector('.process-step-inner') || step;
      let textEl = inner.querySelector(':scope > .process-step-text');
      if (!textEl) {
        inner.innerHTML = '<div class="process-step-text"></div>';
        textEl = inner.querySelector('.process-step-text');
      }
      textEl.textContent = text;
    }

    function addProcessOutline(body, outline) {
      if (!body) return;
      const items = (Array.isArray(outline) ? outline : [])
        .map((item) => String(item))
        .filter(Boolean);
      if (!items.length) return;
      let step = body.querySelector('.process-outline');
      if (!step) {
        step = document.createElement('div');
        step.className = 'process-step process-outline';
        step.innerHTML =
          `<div class="process-step-inner"><div class="process-outline-label">${escapeHtml(t('app.researchOutline'))}</div>` +
          '<ul class="process-thought-list"></ul></div>';
        appendProcessStep(body, step);
      }
      const ul = step.querySelector('ul');
      if (!ul) return;
      ul.innerHTML = '';
      for (const item of items.slice(0, 8)) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
    }

    function buildFaviconCluster(sources) {
      const hosts = [];
      const seen = new Set();
      for (const s of sources) {
        const host = hostFromUrl(s.url);
        if (!host || seen.has(host)) continue;
        seen.add(host);
        hosts.push(host);
        if (hosts.length >= 8) break;
      }
      if (!hosts.length) return '';
      const imgs = hosts
        .map(
          (host) =>
            `<span class="process-favicon search-result-favicon-fallback" aria-hidden="true" data-host="${escapeAttr(host)}">${escapeHtml(host[0].toUpperCase())}</span>`
        )
        .join('');
      return `<div class="process-favicon-cluster" aria-hidden="true">${imgs}</div>`;
    }

    function updateProcessSearch(body, sources = [], totalResults = 0) {
      if (!body) return;
      body
        .querySelectorAll('.process-search-count, .process-browse')
        .forEach((element) => element.remove());
      const safeSources = (Array.isArray(sources) ? sources : [])
        .map((source, index) => ({
          title: String(source?.title || t('app.webSource')),
          url: safeExternalUrl(source?.url),
          content: String(source?.content || source?.snippet || ''),
          publishedDate: source?.publishedDate,
          index: source?.index || index + 1,
        }))
        .filter((source) => source.url);
      const count = Math.max(Number(totalResults) || 0, safeSources.length);
      if (!count && !safeSources.length) return;

      const countStep = document.createElement('div');
      countStep.className = 'process-step process-search-count';
      countStep.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" />
        </svg>
        <span class="process-search-label">${t('app.searchCount', { n: count || safeSources.length })}</span>
        ${buildFaviconCluster(safeSources)}`;

      // Order: thought → search → analysis → browse
      const thought = body.querySelector('.process-thought');
      const analysis = body.querySelector('.process-analysis');
      if (thought && !analysis) thought.after(countStep);
      else if (thought && analysis) body.insertBefore(countStep, analysis);
      else if (analysis) body.insertBefore(countStep, analysis);
      else appendProcessStep(body, countStep);

      if (!safeSources.length) return;

      const PREVIEW = 4;
      const browseStep = document.createElement('div');
      browseStep.className = 'process-step process-browse';
      browseStep.innerHTML = `
        <div class="process-browse-heading">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
          </svg>
          <span class="process-browse-label">${t('app.browseCount', { n: safeSources.length })}</span>
        </div>
        <div class="process-source-links"></div>`;
      const links = browseStep.querySelector('.process-source-links');
      safeSources.forEach((source, i) => {
        const link = document.createElement('a');
        link.href = source.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = source.url;
        link.dataset.sourceIndex = String(source.index || i + 1);
        link.innerHTML = `${escapeHtml(source.title)}<span class="process-link-ext" aria-hidden="true">↗</span>`;
        if (i >= PREVIEW) link.hidden = true;
        link.addEventListener('click', (e) => {
          if (e.metaKey || e.ctrlKey || e.button === 1) return;
          e.preventDefault();
          openSearchResultsDrawer(safeSources, source.index || i + 1);
        });
        links.appendChild(link);
      });
      if (safeSources.length > PREVIEW) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'process-view-all';
        moreBtn.textContent = t('app.viewAll');
        moreBtn.addEventListener('click', () => {
          const open = moreBtn.dataset.open === '1';
          links.querySelectorAll('a').forEach((a, i) => {
            if (i >= PREVIEW) a.hidden = open;
          });
          moreBtn.dataset.open = open ? '' : '1';
          moreBtn.textContent = open ? t('app.viewAll') : t('app.collapse');
        });
        browseStep.appendChild(moreBtn);
      }
      // After analysis if present, else after search count
      if (analysis && analysis.parentNode === body) analysis.after(browseStep);
      else countStep.after(browseStep);
    }

    return {
      completedProcessLabel,
      createProcessTimelineElement,
      setProcessTimelineLabel,
      appendProcessStep,
      fillProcessTextContent,
      addProcessThought,
      updateProcessAnalysis,
      addProcessOutline,
      updateProcessSearch,
    };
  }

  window.HLabsProcessTimeline = { create };
})();
