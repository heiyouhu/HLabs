/* HLabs Message list rendering — extracted from app.js.
 * Classic script exposing window.HLabsMessageListUi. Bridge context is supplied
 * once via init(ctx) from app.js; load before app.js. */
(function () {
  'use strict';

  let state;
  let dom;
  let t;
  let escapeHtml;
  let safeExternalUrl;
  let clearCodeBlocks;
  let welcomeScreenHtml;
  let getConv;
  let scrollBottom;
  let markdownHtmlFor;
  let bindCitationClicks;
  let openSearchResultsDrawer;
  let messageToMarkdown;
  let showToast;
  let retryConversation;
  let decorate;
  let isEmptyImageOnlyContent;
  let imageDataUrl;
  let buildClarifySummaryElement;
  let buildKbRefsElement;
  let appendUsageNote;
  let createProcessTimelineElement;
  let completedProcessLabel;
  let addProcessThought;
  let updateProcessSearch;
  let updateProcessAnalysis;
  let addProcessOutline;

  function init(bridge) {
    ({
      state,
      dom,
      t,
      escapeHtml,
      safeExternalUrl,
      clearCodeBlocks,
      welcomeScreenHtml,
      getConv,
      scrollBottom,
      markdownHtmlFor,
      bindCitationClicks,
      openSearchResultsDrawer,
      messageToMarkdown,
      showToast,
      retryConversation,
      decorate,
      isEmptyImageOnlyContent,
      imageDataUrl,
      buildClarifySummaryElement,
      buildKbRefsElement,
      appendUsageNote,
      createProcessTimelineElement,
      completedProcessLabel,
      addProcessThought,
      updateProcessSearch,
      updateProcessAnalysis,
      addProcessOutline,
    } = bridge);
  }

  function associateNode(node, msg) {
    messageByNode.set(node, msg);
    decorate?.(node, msg);
  }

  function messageForNode(node) {
    return messageByNode.get(node);
  }

  // 分页渲染：长会话仅渲染末尾 N 条，顶部提供“加载更早消息”
  const MESSAGE_PAGE_SIZE = 50;
  const MAX_TRACKED_CONVERSATIONS = 500;
  const messageVisibleCount = new Map(); // convId -> visible count
  const messageByNode = new WeakMap();
  const messageStamp = new WeakMap();
  let lastRenderedConvId = null;
  // Compared with ===. Strings compare by value; arrays and usage objects
  // compare by identity, so an in-place mutation of search sources would keep
  // the previous bubble. Callers replace those arrays.
  const MESSAGE_STAMP_FIELDS = [
    'role',
    'content',
    'truncated',
    'thinking',
    'vision',
    'analysis',
    'plan',
    'searchCount',
    'searchLog',
    'searchDegraded',
    'sources',
    'duration',
    'rounds',
    'images',
    'attachments',
    'kb',
    'kbTrimmed',
    'outline',
    'clarify',
    'usage',
    'model',
    'contextWindow',
  ];

  function messageDomStamp(msg) {
    return {
      role: msg.role,
      content: msg.content || '',
      truncated: msg.truncated === true,
      thinking: msg.thinking || '',
      vision: msg.visionDescription || '',
      analysis: msg.searchAnalysis || '',
      plan: msg.searchPlanThought || '',
      searchCount: msg.searchResultCount || 0,
      searchLog: msg.searchLog || null,
      searchDegraded: Boolean(msg.searchDegraded),
      sources: msg.searchSources || null,
      duration: msg.durationMs || 0,
      rounds: msg.researchRounds || 0,
      images: msg.images || null,
      video: msg.video?.name || null,
      attachments: msg.attachments || null,
      kb: msg.kbRefs || null,
      kbTrimmed: msg.kbTrimmed || null,
      outline: msg.researchOutline || null,
      clarify: msg.researchClarify || null,
      usage: msg.usage || null,
      model: msg.modelId || '',
      contextWindow: msg.contextWindow || 0,
    };
  }

  function sameMessageStamp(prev, next) {
    if (!prev || !next) return false;
    for (const key of MESSAGE_STAMP_FIELDS) {
      if (prev[key] !== next[key]) return false;
    }
    return true;
  }

  function stampMessageNode(node, msg) {
    messageByNode.set(node, msg);
    decorate?.(node, msg);
    messageStamp.set(node, messageDomStamp(msg));
  }

  function getVisibleCount(conv) {
    if (!conv) return MESSAGE_PAGE_SIZE;
    return messageVisibleCount.get(conv.id) || MESSAGE_PAGE_SIZE;
  }

  function renderMessages() {
    const conv = getConv();

    if (!conv || !Array.isArray(conv.messages) || conv.messages.length === 0) {
      clearCodeBlocks();
      // The welcome screen IS this conversation's rendered state. Without
      // recording it here, the first real message later looks like a switch
      // back to the same id and loses the force-scroll a just-sent bubble needs.
      lastRenderedConvId = conv ? conv.id : null;
      const existingWelcome = dom.messages.querySelector('.welcome');
      const existingModes = dom.messages.querySelector('.welcome-modes');
      const canPatch =
        existingWelcome &&
        existingModes &&
        existingModes.querySelectorAll('.welcome-mode-item').length === 2;
      if (canPatch) {
        // 保留胶囊 DOM 做弹簧滑动，避免整块替换导致的无动画/闪烁
        const temp = document.createElement('div');
        temp.innerHTML = welcomeScreenHtml();
        const newWelcome = temp.firstElementChild;
        const newChildren = [...newWelcome.children].filter(
          (c) => !c.classList.contains('welcome-modes')
        );
        [...existingWelcome.children].forEach((child) => {
          if (!child.classList.contains('welcome-modes')) child.remove();
        });
        newChildren.forEach((child) => existingWelcome.appendChild(child));
        // 同步胶囊 active（switchAppMode 已调 updateCapsule，但直接打开页面时也需同步）
        const mode = state.appMode;
        existingModes.querySelectorAll('.welcome-mode-item').forEach((el) => {
          const on = el.dataset.mode === mode;
          el.classList.toggle('active', on);
          el.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        requestAnimationFrame(() => {
          if (window.__agentCapsuleAttach) window.__agentCapsuleAttach();
          else {
            existingModes.querySelectorAll('.welcome-mode-item').forEach(() => {});
          }
        });
        return;
      }
      dom.messages.innerHTML = welcomeScreenHtml();
      // Attach swipe handling to the freshly injected welcome capsule
      requestAnimationFrame(() => {
        if (window.__agentCapsuleAttach) window.__agentCapsuleAttach();
      });
      return;
    }
    const container = dom.messagesContainer;
    const prevConvId = lastRenderedConvId;
    const start = Math.max(0, conv.messages.length - getVisibleCount(conv));
    const desired = conv.messages.slice(start);
    const earlierNode = dom.messages.querySelector(':scope > .load-earlier-wrap');
    const messageNodes = [];
    let foreign = false;
    for (const child of dom.messages.children) {
      if (child === earlierNode) continue;
      if (child.classList.contains('message')) messageNodes.push(child);
      else foreign = true;
    }

    // Reuse a run of bubbles whose message object and visible fields still
    // match. Opening another conversation misses (different objects) and
    // falls through to a full rebuild, which itself hits the markdown cache.
    // Loading earlier messages prepends; a retry drops the tail.
    let offset = 0;
    let reuse = 0;
    if (!foreign && messageNodes.length) {
      const first = messageByNode.get(messageNodes[0]);
      const found = first ? desired.indexOf(first) : -1;
      if (found >= 0) {
        offset = found;
        for (let i = 0; i < messageNodes.length && offset + i < desired.length; i++) {
          const msg = desired[offset + i];
          const node = messageNodes[i];
          if (messageByNode.get(node) !== msg) break;
          if (!sameMessageStamp(messageStamp.get(node), messageDomStamp(msg))) break;
          reuse += 1;
        }
      }
    }

    const unchanged =
      !foreign &&
      offset === 0 &&
      reuse === desired.length &&
      messageNodes.length === desired.length;
    if (unchanged) {
      lastRenderedConvId = conv.id;
      syncLoadEarlier(earlierNode, conv, start);
      return;
    }

    // Reuse matching trailing bubbles too, so editing one message in the middle
    // does not rebuild every bubble after it (markdown parse + DOM churn).
    let suffix = 0;
    if (!foreign) {
      while (
        suffix < messageNodes.length - reuse &&
        desired.length - 1 - suffix >= offset + reuse
      ) {
        const node = messageNodes[messageNodes.length - 1 - suffix];
        const msg = desired[desired.length - 1 - suffix];
        if (messageByNode.get(node) !== msg) break;
        if (!sameMessageStamp(messageStamp.get(node), messageDomStamp(msg))) break;
        suffix += 1;
      }
    }

    const prevScrollTop = container ? container.scrollTop : 0;
    const prevScrollHeight = container ? container.scrollHeight : 0;
    const prependedBefore = offset > 0 && prevConvId === conv.id && messageNodes[0] && reuse > 0;
    const firstPrefixNode = reuse > 0 ? messageNodes[0] : null;
    const firstSuffixNode = suffix > 0 ? messageNodes[messageNodes.length - suffix] : null;

    // A full rebuild drops every code id. A partial reuse must keep the ids
    // belonging to bubbles that stay on screen, or their copy buttons 404.
    if (reuse === 0 && suffix === 0) clearCodeBlocks();
    for (let i = reuse; i < messageNodes.length - suffix; i++) messageNodes[i].remove();

    const before = document.createDocumentFragment();
    for (let i = 0; i < offset; i++) appendRenderedMessage(before, desired[i]);
    if (before.childNodes.length) {
      dom.messages.insertBefore(before, firstPrefixNode || firstSuffixNode || null);
    }

    const middle = document.createDocumentFragment();
    for (let i = offset + reuse; i < desired.length - suffix; i++) {
      appendRenderedMessage(middle, desired[i]);
    }
    if (middle.childNodes.length) dom.messages.insertBefore(middle, firstSuffixNode || null);

    if (foreign) {
      for (const child of [...dom.messages.children]) {
        if (child.classList.contains('message') || child.classList.contains('load-earlier-wrap')) {
          continue;
        }
        child.remove();
      }
    }

    syncLoadEarlier(earlierNode, conv, start);
    // Record the rebuild, not just the no-op early return: prependedBefore and
    // the "don't yank a scrolled-up reader" decision both compare against this
    // id. Leaving it on the previous conversation made the FIRST render of any
    // conversation look like a conversation switch (force bottom) and made
    // load-earlier lose its scroll anchor.
    lastRenderedConvId = conv.id;
    if (prependedBefore && container && firstPrefixNode?.isConnected) {
      // Keep the first previously visible bubble stationary: one layout read
      // (scrollHeight) and one write (scrollTop), no forced jump to bottom.
      container.scrollTop = prevScrollTop + (container.scrollHeight - prevScrollHeight);
    } else {
      scrollBottom(prevConvId !== conv.id);
    }
  }

  function appendRenderedMessage(parent, msg) {
    try {
      const node = renderMessage(msg);
      if (node) parent.appendChild(node);
    } catch (err) {
      // Keep rendering if a malformed legacy message cannot be displayed.
      console.warn('[hlabs] message render failed', msg?.id, err);
      const fallback = document.createElement('div');
      fallback.className = 'message-render-error';
      fallback.textContent = t('app.msgRenderFailed');
      parent.appendChild(fallback);
    }
  }

  function syncLoadEarlier(existing, conv, start) {
    if (start) {
      if (existing && existing.isConnected) {
        setLoadEarlierLabel(existing.firstElementChild, conv, start);
        if (dom.messages.firstElementChild !== existing) dom.messages.prepend(existing);
      } else {
        dom.messages.prepend(createLoadEarlier(conv, start));
      }
      return;
    }
    if (existing) existing.remove();
  }

  function createLoadEarlier(conv, start) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'load-earlier-btn';
    setLoadEarlierLabel(btn, conv, start);
    btn.addEventListener('click', () => {
      const current = getConv() || conv;
      const cur = getVisibleCount(current);
      messageVisibleCount.set(current.id, cur + MESSAGE_PAGE_SIZE);
      if (messageVisibleCount.size > MAX_TRACKED_CONVERSATIONS) {
        const oldest = messageVisibleCount.keys().next().value;
        if (oldest !== undefined && oldest !== current.id) messageVisibleCount.delete(oldest);
      }
      renderMessages();
    });
    const wrap = document.createElement('div');
    wrap.className = 'load-earlier-wrap';
    wrap.appendChild(btn);
    return wrap;
  }

  function setLoadEarlierLabel(btn, conv, start) {
    btn.textContent = t('app.loadEarlier', {
      n: Math.min(MESSAGE_PAGE_SIZE, start),
      total: conv.messages.length,
    });
  }

  function renderNewUserMessage(conv, msg) {
    const previous = conv.messages.length - 1;
    const start = Math.max(0, conv.messages.length - getVisibleCount(conv));
    const nodes = [...dom.messages.children];
    const earlier = nodes[0]?.matches('.load-earlier-wrap') ? nodes.shift() : null;
    const previousStart = previous - nodes.length;
    // Navigation, retries, or overlapping stops can change either side of this
    // comparison. Rebuild if the mounted bubbles aren't the previous transcript.
    if (
      state.activeId !== conv.id ||
      previousStart < 0 ||
      previousStart > start ||
      Boolean(earlier) !== previousStart > 0 ||
      nodes.some((node, index) => messageByNode.get(node) !== conv.messages[previousStart + index])
    ) {
      renderMessages();
      // Sending a message must reveal the newly appended bubble even when the
      // fallback rebuild ran while state.userScrolledUp was true (renderMessages
      // then deliberately passed force=false and returned without scrolling).
      scrollBottom(true);
      return;
    }
    for (const node of nodes.slice(0, start - previousStart)) node.remove();
    if (earlier) setLoadEarlierLabel(earlier.firstElementChild, conv, start);
    else if (start) dom.messages.prepend(createLoadEarlier(conv, start));
    dom.messages.appendChild(renderMessage(msg));
    scrollBottom(true);
    lastRenderedConvId = conv.id;
  }

  function renderMessage(msg) {
    if (msg.role === 'user') {
      const div = document.createElement('div');
      div.className = 'message message-user';
      const inner = document.createElement('div');
      inner.className = 'message-content';

      if (msg.video) {
        const video = document.createElement('video');
        video.className = 'msg-video-preview';
        video.controls = true;
        video.preload = 'metadata';
        video.title = msg.video.name || t('app.videoMessage');
        if (/^data:video\/(mp4|webm);base64,/.test(msg.video.base64)) {
          video.src = msg.video.base64;
          inner.appendChild(video);
        } else {
          inner.appendChild(document.createTextNode(video.title));
        }
      }
      if (msg.images) {
        for (const img of msg.images) {
          const p = document.createElement('div');
          p.className = 'msg-image-preview';
          const src = img.base64 ? safeExternalUrl(imageDataUrl(img), true) : '';
          if (src) {
            const image = document.createElement('img');
            image.src = src;
            image.alt = '';
            p.appendChild(image);
          }
          const status = document.createElement('span');
          status.className = 'msg-image-status';
          status.textContent =
            img.unavailable || !src ? t('app.imgUnavailable') : t('app.imgUploaded');
          p.appendChild(status);
          inner.appendChild(p);
        }
      }
      if (msg.attachments?.length) {
        const files = document.createElement('div');
        files.className = 'message-file-list';
        files.innerHTML = msg.attachments
          .map(
            (file) =>
              `<span>▤ ${escapeHtml(file.name)}${file.truncated ? ' · ' + t('app.truncated') : ''}</span>`
          )
          .join('');
        inner.appendChild(files);
      }
      if (msg.content) {
        // NB: not named `t` — that shadows the i18n helper for the whole block.
        const textEl = document.createElement('div');
        textEl.textContent = msg.content;
        inner.appendChild(textEl);
      } else if (isEmptyImageOnlyContent(msg.content) && msg.images?.length) {
        // An image-only turn has no text of its own; label it in the UI language
        // rather than persisting a placeholder (see isEmptyImageOnlyContent).
        const label = document.createElement('div');
        label.textContent = t('app.imageOnlyMessage');
        label.style.color = 'var(--text-muted)';
        inner.appendChild(label);
      }
      div.appendChild(inner);
      stampMessageNode(div, msg);
      return div;
    } else if (msg.role === 'assistant') {
      const div = document.createElement('div');
      div.className = 'message message-assistant';
      div.innerHTML = `
        <div class="message-avatar"><img src="/assets/logo.png" alt="HLabs" width="28" height="28" /></div>
        <div class="message-body">
          <div class="message-content markdown-body"></div>
          <div class="message-actions" style="opacity:1">
            <button class="action-btn copy-btn" title="${t('app.copy')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.copy')}</span>
            </button>
            <button class="action-btn md-btn" title="${t('app.copyMarkdown')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M4 5h16v14H4z"/><path d="M8 9v6M8 15l-2-2M8 15l2-2M13 9v6M13 15l3-3v3"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.copyMarkdown')}</span>
            </button>
            <button class="action-btn retry-btn" title="${t('app.retry')}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
              </svg>
              <span class="action-label">${window.HLabsUtils.t('app.retry')}</span>
            </button>
          </div>
        </div>
      `;
      const contentDiv = div.querySelector('.message-content');

      // Deep-research clarify brief: replays above the timeline exactly where
      // the live card collapsed into it.
      if (msg.researchClarify) {
        contentDiv.appendChild(buildClarifySummaryElement(msg.researchClarify));
      }

      // Search-process timeline only (DeepSeek-style narrative; no final-model reasoning)
      const hasSearch = Boolean(
        msg.searchSources?.length || msg.searchResultCount || msg.searchPlanThought
      );
      if (hasSearch || msg.searchAnalysis || msg.searchLog) {
        const researchMeta =
          msg.researchRounds > 0 || msg.researchOutline?.length
            ? {
                rounds: msg.researchRounds || 0,
                sources: msg.searchSources?.length || msg.searchResultCount || 0,
              }
            : null;
        const timeline = createProcessTimelineElement(
          completedProcessLabel(true, true, msg.durationMs, researchMeta)
        );
        const timelineBody = timeline.querySelector('.process-timeline-body');
        if (msg.searchLog) window.HLabsWebResearch.progress(timelineBody, 'done', msg.searchLog);
        // plan thought → search+favicon → analysis → outline → browse
        const planText = msg.searchPlanThought || '';
        if (planText) addProcessThought(timelineBody, planText);
        if (msg.searchSources?.length || msg.searchResultCount) {
          updateProcessSearch(
            timelineBody,
            msg.searchSources || [],
            msg.searchResultCount || msg.searchSources?.length || 0
          );
        }
        if (msg.searchAnalysis) updateProcessAnalysis(timelineBody, msg.searchAnalysis);
        if (msg.researchOutline?.length) addProcessOutline(timelineBody, msg.researchOutline);
        contentDiv.appendChild(timeline);
      } else if (msg.thinking) {
        // No search: optional plain thinking block
        const timeline = createProcessTimelineElement(
          completedProcessLabel(true, false, msg.durationMs)
        );
        addProcessThought(timeline.querySelector('.process-timeline-body'), msg.thinking);
        contentDiv.appendChild(timeline);
      }

      if (msg.searchDegraded) window.HLabsWebResearch.warning(contentDiv);
      // Replay image analysis in the same disclosure as the live turn.
      if (msg.visionDescription) {
        let timeline = contentDiv.querySelector('.process-timeline');
        if (!timeline) {
          timeline = createProcessTimelineElement(
            completedProcessLabel(false, false, msg.durationMs)
          );
          contentDiv.appendChild(timeline);
        }
        const vision = document.createElement('div');
        vision.className = 'process-step process-vision';
        vision.textContent = t('app.imgAnalysis') + ' · ' + msg.visionDescription;
        timeline.querySelector('.process-timeline-body').prepend(vision);
      }
      if (msg.content?.trim() && !msg.truncated && (!msg.status || msg.status === 'completed')) {
        contentDiv.querySelectorAll('.process-timeline, .research-brief').forEach((detail) => {
          detail.open = false;
        });
      }

      // Knowledge-base retrieval refs
      if (msg.kbRefs?.length) {
        contentDiv.appendChild(buildKbRefsElement(msg.kbRefs, msg.kbTrimmed));
      }

      // A stored answer that hit the upstream output cap stays marked as clipped
      // after a reload — otherwise reopening the conversation makes it look like
      // a finished answer again.
      // What this stored turn cost, when it was recorded at the time.
      appendUsageNote(contentDiv, msg.usage, msg.modelId, msg.contextWindow);

      if (msg.truncated === true) {
        const truncNote = document.createElement('div');
        truncNote.className = 'truncated-note';
        truncNote.style.cssText = 'margin-top:8px;font-size:12px;color:var(--text-muted)';
        truncNote.textContent = t('app.answerTruncated');
        contentDiv.appendChild(truncNote);
      }

      if (msg.content) {
        const md = document.createElement('div');
        md.innerHTML = markdownHtmlFor(msg);
        contentDiv.appendChild(md);
        bindCitationClicks(md, msg.searchSources);
        if (msg.searchSources?.length) {
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.className = 'view-search-results-btn';
          viewBtn.textContent = t('app.viewResults');
          viewBtn.addEventListener('click', () => openSearchResultsDrawer(msg.searchSources));
          contentDiv.appendChild(viewBtn);
        }
      }

      // Actions
      div.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(msg.content).then(() => showToast(t('app.copied')));
      });
      // The plain copy above is the answer text only. This one is the whole
      // turn — sources, usage, thinking — as Markdown, which is what survives
      // being pasted into a document.
      div.querySelector('.md-btn')?.addEventListener('click', () => {
        navigator.clipboard
          .writeText(messageToMarkdown(msg))
          .then(() => showToast(t('app.copiedMarkdown')));
      });
      div.querySelector('.retry-btn').addEventListener('click', () => {
        retryConversation(getConv(), msg);
      });

      stampMessageNode(div, msg);
      return div;
    }
  }

  window.HLabsMessageListUi = {
    init,
    renderMessages,
    renderNewUserMessage,
    renderMessage,
    getVisibleCount,
    messageDomStamp,
    sameMessageStamp,
    associateNode,
    messageForNode,
  };
})();
