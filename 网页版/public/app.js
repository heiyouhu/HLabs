/* ─── HLabs Chat Application ─── */
(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════════════
  //  STATE
  // ═══════════════════════════════════════════════════════════════════
  const HISTORY_PAGE_SIZE = 80;
  const state = {
    mode: 'welcome',
    conversations: [],
    activeProjectId: window.HLabsStorage?.DEFAULT_PROJECT_ID || 'default-project',
    activeId: null,
    storageReady: false,
    isStreaming: false,
    attachments: [],
    textAttachments: [],
    thinkingDepth: 'none',
    userScrolledUp: false,
    abortController: null,
    model: null,
    modelList: [],
    personalization: { tone: 'default', customInstructions: '' },
    profile: { nickname: '', occupation: '', details: '' },
    memories: [],
    memoryEnabled: true,
    appMode: 'chat',
    // 联网搜索由输入框「+」菜单按需开启；默认关闭，避免首屏常驻一排工具。
    // 密钥可留空走服务器 .env。
    webSearch: { enabled: false, mode: 'auto', provider: 'auto', clarify: true, apiKey: '' },
    // 工具调用默认关闭：v1 只有一个内置工具，且不是所有供应商都接得住。
    toolsEnabled: false,
    // 深度研究（+ 菜单）：armed 是一次性待发状态（发送后清除，不持久化），
    // preset 是快速/深入档位偏好（settings store，随设置同步）。
    deepResearch: { armed: false, preset: 'deep' },
    // Token usage per model, device-local (see usageStats in the sync skip list):
    // two devices summing into one counter would double-count.
    usageStats: {},
    // USD per 1M tokens from /api/pricing; absent for models the catalog omits.
    modelPrices: {},
    // Hand-entered USD per 1M tokens, keyed by model id. Needed because the
    // catalog can still be unreachable (offline, or a proxy whose fake-IP pool
    // is not the default 198.18.0.0/15), and because local/self-hosted models
    // are in no catalog at all.
    customPrices: {},
    // Projects (= folders). Each carries a standing system prompt and a set of
    // bound knowledge-base documents; a conversation's projectId links to one.
    projects: [],
    pinnedChats: [],
    // 历史列表分页/错误状态：与 CSS :empty 解耦，避免静默空
    historyLoading: false,
    historyError: null,
    historyHasMore: false,
    historyTotalHint: null,
  };

  /** Chat knowledge-base manager, initialized at the bottom of this closure. */
  let chatKbUi = null;
  /** Folder picked for the next welcome-screen message, before a conversation exists. */
  let knowledgeBaseDraft = null;

  // Expose state and toast for the agent mode module
  window.__appState = state;
  window.__toast = (msg) => showToast(msg);
  // mode-capsule 等同源模块的受控命令接口：不再直改 appState 裸字段，
  // 卡死自愈走 setStreamingMode 的正规 UI 同步路径。
  window.__appApi = {
    /** 流式进行中却没有 abortController = 上次异常残留，安全解锁。 */
    clearStuckStream() {
      if (state.isStreaming && !state.abortController) {
        state.isStreaming = false;
        setStreamingMode(false);
        return true;
      }
      return false;
    },
    /** 仅允许回 chat 模式（code 是同源跳转，不需要写状态）。 */
    applyChatMode() {
      if (state.appMode !== 'chat') {
        state.appMode = 'chat';
        return true;
      }
      return false;
    },
  };

  // Model is an explicit choice from the user's custom providers
  function getModel() {
    if (state.model) return state.model;
    // Auto-select first available model
    if (state.modelList.length > 0) {
      const first = state.modelList.find((m) => m.available !== false);
      if (first) {
        state.model = first.id;
        localStorage.setItem('hlabs_model', first.id);
        return first.id;
      }
    }
    return null;
  }

  // ═══════════════════════════════════════════════════════════════════
  //  DOM REFS
  // ═══════════════════════════════════════════════════════════════════
  const $ = (s) => document.querySelector(s);
  const dom = {
    sidebar: $('#sidebar'),
    sidebarToggle: $('#sidebar-toggle'),
    searchTrigger: $('#search-trigger'),
    historyList: $('#history-list'),
    projectSelect: $('#project-select'),
    newChatBtn: $('#new-chat-btn'),

    messages: $('#messages'),
    messagesContainer: $('#messages-container'),
    inputArea: $('#input-area'),
    inputContent: $('#input-content'),
    sendBtn: $('#send-btn'),
    toolsBtn: $('#tools-btn'),
    toolsMenu: $('#tools-menu'),
    researchModeBtn: $('#research-mode-btn'),
    searchToggleBtn: $('#search-toggle-btn'),
    searchToggleLabel: $('#search-toggle-label'),
    searchActiveBtn: $('#search-active-btn'),
    fileInput: $('#file-input'),
    attachmentPreview: $('#attachment-preview'),
    modeControlBtn: $('#model-control-btn'),
    modeControlLabel: $('#model-control-label'),
    modeControlMenu: $('#mode-control-menu'),
  };

  // Code-block storage (avoids huge/fragile data-code attributes).
  // Bounded: old entries are evicted so long sessions cannot grow unbounded.
  const MAX_CODE_BLOCKS = 500;
  const codeBlocks = new Map();
  const objectUrls = new Set();
  // Completed assistant bubbles reuse parsed HTML across conversation switches.
  // Keyed by the message object so a content edit misses, and so the cache
  // dies with the conversation instead of pinning detached DOM.
  const markdownHtmlCache = new WeakMap();
  let recordingBlocks = null;

  function storeCodeBlock(id, code) {
    // delete+set moves a re-registered block to the newest end, so a cache
    // hit does not become the next eviction while its bubble is on screen.
    if (codeBlocks.has(id)) codeBlocks.delete(id);
    codeBlocks.set(id, code);
    while (codeBlocks.size > MAX_CODE_BLOCKS) {
      const oldest = codeBlocks.keys().next().value;
      if (oldest === undefined) break;
      codeBlocks.delete(oldest);
    }
  }

  function rememberCodeBlock(id, code) {
    storeCodeBlock(id, code);
    if (recordingBlocks) recordingBlocks.push({ id, code });
  }

  function markdownHtmlFor(msg) {
    const sources = msg.searchSources;
    const cached = markdownHtmlCache.get(msg);
    if (cached && cached.content === msg.content && cached.sources === sources) {
      for (const block of cached.blocks) storeCodeBlock(block.id, block.code);
      return cached.html;
    }
    recordingBlocks = [];
    const html = renderMarkdown(msg.content, { sources });
    const blocks = recordingBlocks;
    recordingBlocks = null;
    markdownHtmlCache.set(msg, { content: msg.content, sources, html, blocks });
    return html;
  }

  function clearCodeBlocks() {
    codeBlocks.clear();
  }

  function trackObjectUrl(url) {
    objectUrls.add(url);
    return url;
  }

  function releaseObjectUrl(url) {
    if (!url) return;
    objectUrls.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }

  function releaseAllObjectUrls() {
    for (const url of [...objectUrls]) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    objectUrls.clear();
  }

  // ═══════════════════════════════════════════════════════════════════
  //  UTILITIES
  // ═══════════════════════════════════════════════════════════════════
  // Pure helpers now live in /js/hlabs-utils.js; keep local names so the rest
  // of this file can migrate incrementally without touching every call site.
  // Markdown 专用的 configureMarked / sanitizeMarkdownHtml / injectCitationChips /
  // safeCodeLanguage 已随渲染逻辑移入 js/markdown-render.js，此处不再解构。
  const {
    uid,
    generateTitle,
    escapeHtml,
    escapeAttr,
    authHeaders,
    safeExternalUrl,
    readComposerText,
    MAX_COMPOSER_CHARS,
    MAX_API_MESSAGES,
    apiMessageWindow,
    assistantInsertIndex,
    hostFromUrl,
    siteLabelFromHost,
    formatSourceDate,
    createThrottledTextWriter,
    readableBytes,
  } = window.HLabsUtils;
  // ─── app i18n strings (HLabs) ─────────────────────────────────────────────

  function openSearchResultsDrawer(sources, highlightIndex) {
    const drawer = document.getElementById('search-results-drawer');
    const listEl = document.getElementById('search-results-list');
    const backdrop = document.getElementById('search-results-backdrop');
    if (!drawer || !listEl) return;
    const items = Array.isArray(sources) ? sources : [];
    listEl.innerHTML = items
      .map((s, i) => {
        const url = safeExternalUrl(s.url);
        const host = hostFromUrl(url);
        // `index` arrives from imported backups and from the sync store, not
        // only from this app's own code — it must not reach the template as
        // markup. Coerce to a positive integer, and keep the fallback ordinal.
        const n = Math.max(1, Math.trunc(Number(s.index)) || i + 1);
        const snip = String(s.content || s.snippet || '')
          .replace(/\s+/g, ' ')
          .slice(0, 120);
        const date = formatSourceDate(s.publishedDate || s.date);
        const label = siteLabelFromHost(host);
        const active = highlightIndex != null && Number(highlightIndex) === n ? ' is-active' : '';
        return `<a class="search-result-card${active}" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer" data-cite="${n}">
          <div class="search-result-card-top">
            <span class="search-result-favicon-fallback">${escapeHtml((label || host || '·').slice(0, 1).toUpperCase())}</span>
            <span class="search-result-meta">
              <span class="search-result-host">${escapeHtml(host || label || t('app.srcFallback'))}</span>
              ${date ? `<span class="search-result-dot">|</span><span class="search-result-date">${escapeHtml(date)}</span>` : ''}
            </span>
            <span class="search-result-idx">${n}</span>
          </div>
          <div class="search-result-title">${escapeHtml(s.title || url)}</div>
          ${snip ? `<div class="search-result-snippet">${escapeHtml(snip)}</div>` : ''}
        </a>`;
      })
      .join('');
    window.HLabsWebResearch.sources(drawer, listEl);
    drawer.style.display = '';
    drawer.setAttribute('aria-hidden', 'false');
    if (backdrop) backdrop.style.display = '';
    if (highlightIndex != null) {
      const card = listEl.querySelector(`[data-cite="${Number(highlightIndex)}"]`);
      card?.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeSearchResultsDrawer() {
    const drawer = document.getElementById('search-results-drawer');
    const backdrop = document.getElementById('search-results-backdrop');
    if (drawer) {
      drawer.style.display = 'none';
      drawer.setAttribute('aria-hidden', 'true');
    }
    if (backdrop) backdrop.style.display = 'none';
  }

  function bindCitationClicks(root, sources) {
    if (!root || !sources?.length) return;
    root.querySelectorAll('.cite-chip').forEach((el) => {
      if (el.dataset.boundCite) return;
      el.dataset.boundCite = '1';
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openSearchResultsDrawer(sources, el.dataset.cite);
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MODE CAPSULE & LABEL
  // ═══════════════════════════════════════════════════════════════════

  function updateTopBar() {
    const label = document.getElementById('mode-label');
    if (!label) return;
    const title = state.mode === 'chat' ? getConv()?.title : '';
    label.hidden = !title;
    label.textContent = title || '';
    label.title = label.textContent;
  }

  function setStreamingMode(active) {
    document.getElementById('main-area')?.classList.toggle('is-streaming', !!active);
    const picker = document.getElementById('workspace-switch');
    if (picker) picker.disabled = !!active;
    updateTopBar();
  }

  /** Expose for agent module */
  window.__setStreamingMode = setStreamingMode;
  window.__updateTopBar = updateTopBar;

  // ═══════════════════════════════════════════════════════════════════
  //  ROUTING & LAYOUT
  // ═══════════════════════════════════════════════════════════════════
  function applyLayout(mode) {
    const main = document.getElementById('main-area');
    main.classList.toggle('welcome-layout', mode === 'welcome');
    main.classList.toggle('chat-layout', mode === 'chat');
    state.mode = mode;
    updateTopBar();
    syncComposerAvailability();
    chatKbUi?.sync();
  }

  function navigateTo(path) {
    history.pushState(null, '', path);
    handleRoute();
  }

  // Monotonic navigation ticket; see the guard in handleRoute().
  let routeSeq = 0;

  async function handleRoute() {
    // Rapid navigation interleaves awaits: a slow getConversation for A could
    // resolve after B was already rendered and overwrite it. Every navigation
    // takes a ticket and stale ones bail out after awaiting.
    const seq = ++routeSeq;
    // Chat: abort stream on navigation.
    if (state.isStreaming && state.appMode === 'chat') {
      stopStreaming();
    }
    // Staged attachments belong to the conversation the user was just in.
    clearComposerAttachments();
    const path = location.pathname;
    const match = path.match(/^\/c\/([a-f0-9-]+)$/);

    if (match) {
      const id = match[1];
      let conv = state.conversations.find((c) => c.id === id);
      // 若不在内存 headers（分页 80 外）或仅为轻量 header（无 messages），按需拉全量
      const needsFull = !conv || !Array.isArray(conv.messages);
      if (needsFull && window.HLabsStorage?.getConversation) {
        try {
          const full = await window.HLabsStorage.getConversation(id);
          if (seq !== routeSeq) return; // superseded by a newer navigation
          if (full) {
            const idx = state.conversations.findIndex((c) => c.id === id);
            if (idx >= 0) state.conversations[idx] = full;
            else {
              state.conversations.unshift(full);
              // 保持按 updatedAt 排序，避免历史列表错序
              state.conversations.sort(
                (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
              );
            }
            invalidateConvIndex();
            conv = full;
          }
        } catch (e) {
          console.warn('getConversation failed', e);
        }
      }
      if (conv) {
        knowledgeBaseDraft = null;
        state.activeId = id;
        persist();
        state.appMode = 'chat';
        state.isStreaming = false;
        applyLayout('chat');
        renderHistory();
        renderMessages();
        scrollBottom(true);
        return;
      }
      // Conversation not found
      state.activeId = null;
      applyLayout('welcome');
      renderHistory();
      dom.messages.innerHTML = `
        <div class="welcome">
          <h1>${window.HLabsUtils.t('app.convNotFound')}</h1>
          <p style="color:var(--text-muted);margin-top:8px">${window.HLabsUtils.t('app.convNotFoundDesc')}</p>
        </div>`;
      return;
    }

    // Default: welcome page
    state.activeId = null;
    applyLayout('welcome');
    renderHistory();
    renderMessages();
  }

  function showToast(msg) {
    const old = document.querySelector('.toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2500);
  }

  /**
   * Labels the Markdown exporter needs.
   *
   * Resolved through `t()` at call time, not captured at load: the language can
   * change while the app is running, and an export taken afterwards must come
   * out in the language the user is currently reading.
   */
  function exportLabels() {
    return {
      you: t('app.exportRoleYou'),
      assistant: t('app.exportRoleAssistant'),
      sources: t('app.searchSourcesTitle'),
      searchAnalysis: t('app.searchAnalysisTitle'),
      thinking: t('app.exportThoughts'),
      tokensIn: t('app.exportTokensIn'),
      tokensOut: t('app.exportTokensOut'),
      tokensTotal: t('app.exportTokensTotal'),
      images: (n) => t('app.exportImages', { n }),
      empty: t('app.exportEmptyTurn'),
      untitled: t('app.untitledConversation'),
      noMessages: t('app.exportNoMessages'),
      exportedAt: t('app.exportStamp'),
      footer: t('app.exportFooter'),
    };
  }

  /** One message as Markdown, including the parts the copy button drops. */
  function messageToMarkdown(msg) {
    return window.HLabsExportMarkdown.renderMessage(msg, exportLabels());
  }

  /** Trigger a download without leaving an object URL behind. */
  function downloadTextFile(name, text, mime) {
    const blob = new Blob([text], { type: mime || 'text/markdown;charset=utf-8' });
    const url = trackObjectUrl(URL.createObjectURL(blob));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    releaseObjectUrl(url);
  }

  /** The whole conversation as a Markdown file. */
  function exportConversation(conv) {
    if (!conv) return;
    const text = window.HLabsExportMarkdown.renderConversation(conv, exportLabels());
    downloadTextFile(window.HLabsExportMarkdown.fileName(conv.title), text);
    showToast(t('app.exportedConversation'));
  }

  /** Announce to screen readers without moving focus. The streaming area is
   *  aria-live="off" (per-token rewrites would flood it), so completion is
   *  reported here once. Clearing first re-announces identical strings. */
  function announce(msg) {
    const el = document.getElementById('sr-announcer');
    if (!el) return;
    el.textContent = '';
    requestAnimationFrame(() => {
      el.textContent = msg;
    });
  }

  function lastUserIdx(msgs) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') return i;
    }
    return -1;
  }

  // Coalesce scroll requests: at most one rAF callback per frame
  let scrollPending = false;
  function scrollBottom(force = false) {
    if (!force && state.userScrolledUp) return;
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(() => {
      scrollPending = false;
      dom.messagesContainer.scrollTop = dom.messagesContainer.scrollHeight;
    });
  }

  // Track manual scroll to pause auto-scroll
  function initScrollTracking() {
    dom.messagesContainer.addEventListener('scroll', () => {
      const el = dom.messagesContainer;
      const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      // User intent wins, including mid-stream: the old code only set this when
      // !isStreaming and then force-rescrolled after 3s, so scrolling up to read
      // during a reply was impossible — the view snapped straight back down.
      state.userScrolledUp = !isAtBottom;
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  MARKDOWN RENDER
  // ═══════════════════════════════════════════════════════════════════
  // ── Markdown 渲染已拆分至 js/markdown-render.js：上下文经 init() 桥接，此处保留同名
  //    薄委托，调用点零改动。代码块缓存（codeBlocks / MAX_CODE_BLOCKS）仍在本文件，
  //    模块通过桥接的 rememberCodeBlock 写入，复制/下载按钮的查表不变。
  const markdownRender = window.HLabsMarkdownRender;
  markdownRender.init({ t, escapeHtml, rememberCodeBlock, dom });
  const renderMarkdown = (...args) => markdownRender.renderMarkdown(...args);
  const createThrottledMarkdownRenderer = (...args) =>
    markdownRender.createThrottledMarkdownRenderer(...args);

  // ═══════════════════════════════════════════════════════════════════
  //  CONVERSATIONS
  // ═══════════════════════════════════════════════════════════════════
  let convById = null;
  function invalidateConvIndex() {
    convById = null;
  }
  function getConv() {
    if (!convById) {
      convById = new Map(state.conversations.map((c) => [c.id, c]));
    }
    return convById.get(state.activeId) || null;
  }

  let persistQueue = Promise.resolve();
  let persistTimer = null;
  const dirtyConversationIds = new Set();
  // Objects captured by markDirty: if the state entry a dirty id maps to has
  // since become a bare header (any wholesale refresh), the snapshot below
  // still needs the full object or the streamed answer never lands.
  const dirtyObjects = new Map();
  const deletedConversationIds = new Set();
  let persistWaiters = [];

  function markDirty(conv) {
    if (!conv || !conv.id || deletedConversationIds.has(conv.id)) return;
    dirtyConversationIds.add(conv.id);
    if (Array.isArray(conv.messages)) dirtyObjects.set(conv.id, conv);
  }

  function persist(opts) {
    if (!state.storageReady || !window.HLabsStorage) return Promise.resolve();
    if (opts?.immediate && persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const waiter = new Promise((resolve) => {
      persistWaiters.push(resolve);
    });
    if (opts?.immediate) {
      flushPersist();
      return waiter;
    }
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersist();
    }, 50);
    return waiter;
  }

  function flushPersist() {
    const waiters = persistWaiters;
    persistWaiters = [];
    const settle = (p) => {
      const done = Promise.resolve(p);
      for (const resolve of waiters) resolve(done);
    };

    const snapshotIds = [...dirtyConversationIds].filter((id) => !deletedConversationIds.has(id));
    for (const id of snapshotIds) {
      dirtyConversationIds.delete(id);
      dirtyObjects.delete(id);
    }
    const activeId = state.activeId;
    const activeProjectId = state.activeProjectId;
    const snapshotSet = new Set(snapshotIds);
    const dirtyConvs = state.conversations
      .filter((c) => snapshotSet.has(c.id))
      .map((c) => (Array.isArray(c.messages) ? c : (dirtyObjects.get(c.id) ?? c)))
      .filter(Boolean);

    if (dirtyConvs.length === 0) {
      persistQueue = persistQueue
        .then(async () => {
          await window.HLabsStorage.setSetting('activeConversationId', activeId);
          await window.HLabsStorage.setSetting('activeProjectId', activeProjectId);
        })
        .catch((error) => {
          console.error(error);
          showToast(persistErrorMessage(error));
        });
      settle(persistQueue);
      return;
    }
    let conversations;
    try {
      conversations = dirtyConvs.map((conversation) => structuredClone(conversation));
    } catch (err) {
      console.error('persist: structuredClone failed', err);
      for (const id of snapshotIds) {
        if (!deletedConversationIds.has(id)) dirtyConversationIds.add(id);
      }
      showToast(persistErrorMessage(err));
      settle(Promise.resolve());
      return;
    }
    persistQueue = persistQueue
      .then(async () => {
        try {
          for (const conversation of conversations) {
            if (deletedConversationIds.has(conversation.id)) continue;
            const saved = await window.HLabsStorage.saveConversation(conversation, {
              baseRev: conversation.rev,
            });
            if (saved && saved.conflict) {
              // Another tab saved (or deleted) this conversation after our
              // snapshot. Keep the stored version rather than clobbering it, and
              // re-sync the UI so the surviving state is what the user sees.
              const latest = await window.HLabsStorage.getConversation(conversation.id).catch(
                () => null
              );
              const live = state.conversations.find((c) => c.id === conversation.id);
              if (latest && live) {
                Object.assign(live, latest);
                invalidateConvIndex();
                if (state.activeId === conversation.id) renderMessages();
                renderHistory();
              } else if (!latest && live) {
                // Deleted remotely while we held a dirty copy — do not resurrect.
                deletedConversationIds.add(conversation.id);
                dirtyObjects.delete(conversation.id);
                state.conversations = state.conversations.filter((c) => c.id !== conversation.id);
                invalidateConvIndex();
                if (state.activeId === conversation.id) {
                  state.activeId = null;
                  applyLayout('welcome');
                  renderMessages();
                }
                renderHistory();
              }
              if (!remoteConflictToastShown) {
                remoteConflictToastShown = true;
                showToast(t('app.remoteConflict'));
              }
              continue;
            }
            if (saved && Number.isFinite(saved.rev)) {
              const live = state.conversations.find((c) => c.id === conversation.id);
              if (live) live.rev = saved.rev;
            }
          }
          await window.HLabsStorage.setSetting('activeConversationId', activeId);
          await window.HLabsStorage.setSetting('activeProjectId', activeProjectId);
        } catch (error) {
          for (const id of snapshotIds) {
            if (!deletedConversationIds.has(id)) dirtyConversationIds.add(id);
          }
          throw error;
        }
      })
      .catch((error) => {
        console.error(error);
        showToast(persistErrorMessage(error));
      });
    settle(persistQueue);
  }

  /** Distinguish a full storage quota from generic persist failures. */
  function persistErrorMessage(error) {
    const name = error?.name || '';
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      return t('app.storageQuota');
    }
    return t('app.saveFailed');
  }

  // ── Multi-tab invalidation (paired with broadcasts in storage.js) ──
  // A remote change must not clobber OUR in-flight state: dirty/deleted ids
  // win (local-first LWW). Clean conversations are refetched; a remote delete
  // drops the cached copy and, for the active conversation, returns to the
  // welcome view. importAll/clearAll in another tab rewrites every store —
  // the only honest reconciliation is a reload.
  try {
    const syncChannel =
      typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('hlabs-sync') : null;
    syncChannel?.addEventListener('message', (event) => {
      void handleRemoteStorageChange(event.data);
    });
  } catch {
    /* BroadcastChannel unavailable — single-tab behavior */
  }

  let remoteConflictToastShown = false;
  /** Peer-client settings arrived while a turn was streaming — adopt next turn. */
  let pendingSharedSettingsRefresh = false;
  /** Last settings snapshot we announced, so a repeated broadcast stays quiet. */
  let lastAppliedSettingsSnapshot = '';

  // Global last-resort error surface: a thrown error anywhere in the UI must
  // be visible to the user once, not only in the console.
  let globalErrorToastShown = false;
  window.addEventListener('error', (event) => {
    console.error('[hlabs] global error', event.error || event.message);
    if (globalErrorToastShown) return;
    globalErrorToastShown = true;
    showToast(t('app.globalError'));
  });
  window.addEventListener('unhandledrejection', (event) => {
    console.warn('[hlabs] unhandled rejection', event.reason);
  });

  async function handleRemoteStorageChange(msg) {
    if (!msg || typeof msg !== 'object' || !state.storageReady) return;
    // Same-tab channel instances receive each other — ignore our own writes.
    if (msg.tabId && msg.tabId === window.HLabsStorage?.tabId) return;
    if (msg.topic === 'all') {
      // Project/settings rows from the peer client (web ⇄ desktop). These are
      // applied to IndexedDB already; adopt them in place instead of reloading.
      // The old reload wiped the composer mid-typing and, because a redundant
      // settings re-push also reached this branch, it could fire every few
      // seconds — "老是同步数据，输入不了东西".
      if (state.isStreaming) {
        // Never yank settings out from under a running turn; the next turn picks
        // them up (sendMessage re-reads settings).
        pendingSharedSettingsRefresh = true;
        return;
      }
      await reloadProjects().catch(() => {});
      renderProjectBar();
      await refreshSharedSettings().catch((err) =>
        console.warn('[HLabs] shared settings refresh failed', err)
      );
      // Toast once per distinct snapshot — a repeated identical broadcast (e.g.
      // the peer re-saving the same value) must not keep nagging.
      const snapshot =
        JSON.stringify(state.modelSettings ?? null) + JSON.stringify(state.webSearch ?? null);
      if (snapshot !== lastAppliedSettingsSnapshot) {
        lastAppliedSettingsSnapshot = snapshot;
        showToast(t('app.remoteSettingsApplied'));
      }
      return;
    }
    if (msg.topic === 'memory') {
      state.memories = await window.HLabsStorage.listMemories().catch(() => state.memories);
      renderMemories();
      return;
    }
    if (msg.topic !== 'conversation' || !msg.id) return;
    const id = msg.id;
    const idx = state.conversations.findIndex((c) => c.id === id);
    if (msg.deleted) {
      // A remote delete must win over a locally dirty copy: otherwise the next
      // flush writes the conversation back and resurrects it.
      dirtyConversationIds.delete(id);
      dirtyObjects.delete(id);
      deletedConversationIds.add(id);
      // Stop a stream running for this conversation: the local delete path
      // does the same, and without it the turn keeps generating — burning
      // tokens to produce an answer whose persistence is already cancelled.
      if (state.activeId === id && state.isStreaming && state.abortController) {
        state.abortController.abort();
      }
      if (idx >= 0) state.conversations.splice(idx, 1);
      invalidateConvIndex();
      if (state.activeId === id) {
        state.activeId = null;
        applyLayout('welcome');
        renderMessages();
      }
      renderHistory();
      return;
    }
    if (deletedConversationIds.has(id)) return;
    if (dirtyConversationIds.has(id)) {
      // Pending local edits: yield to the remote copy only when it is genuinely
      // newer (higher rev), matching the optimistic lock in saveConversation.
      const local = idx >= 0 ? state.conversations[idx] : null;
      if (Number(msg.rev || 0) <= Number(local?.rev || 0)) return;
      dirtyConversationIds.delete(id);
    }
    let conv;
    try {
      conv = await window.HLabsStorage.getConversation(id);
    } catch (e) {
      // A failed read is not a deletion. Treating it as one dropped the
      // conversation from the sidebar, blanked the view when it was active, and
      // threw away any edit that had not reached disk yet.
      console.warn('conversation refresh failed; keeping the local copy', e);
      return;
    }
    if (!conv) {
      if (idx >= 0) state.conversations.splice(idx, 1);
      invalidateConvIndex();
      if (state.activeId === id) {
        state.activeId = null;
        applyLayout('welcome');
        renderMessages();
      }
      renderHistory();
      return;
    }
    if (idx >= 0) {
      // Merge in place instead of replacing the array entry. `doSend` holds the
      // conversation object for the whole stream, and swapping the entry orphaned
      // it: the streamed answer was appended to an object nothing would persist,
      // and the answer vanished. Assigning keeps the identity the send path and
      // the dirty-tracking rely on.
      Object.assign(state.conversations[idx], conv);
    } else {
      state.conversations.unshift(conv);
    }
    invalidateConvIndex();
    // Never rebuild the message list mid-stream: the streaming bubble would be
    // detached from the document and every later token written into a detached
    // node — the answer disappears from the screen while it is being written.
    if (state.activeId === id && !state.isStreaming) renderMessages();
    renderHistory();
  }

  function newConv() {
    const now = Date.now();
    const c = {
      id: uid(),
      projectId: state.activeProjectId,
      title: t('app.newChat'),
      messages: [],
      mountedDocIds: [],
      createdAt: now,
      updatedAt: now,
    };
    state.conversations.unshift(c);
    invalidateConvIndex();
    state.activeId = c.id;
    markDirty(c);
    persist();
    return c;
  }

  /**
   * Drop staged composer attachments.
   *
   * These lived only in `state` and were cleared in exactly one place — inside
   * doSend, after a successful send. Switching conversation, starting a new
   * session or routing to a conversation therefore carried the previous
   * conversation's images and text files into the next message, silently
   * attaching content the user never chose for that conversation.
   */
  function clearComposerAttachments() {
    if (state.attachments?.length || state.textAttachments?.length) {
      state.attachments = [];
      // 「解析中…」的文档附件不发随消息走，也不能被清掉：解析完成后它还
      // 停在输入卡上，用户可以随下一条消息发送。
      state.textAttachments = state.textAttachments.filter((item) => item.parsing);
      renderAttachments();
      updateSendBtn();
    }
  }

  /**
   * True when a stored user turn has no text of its own — either empty (the
   * shape written from now on) or the legacy Chinese sentinel left by older
   * builds, so old conversations keep working.
   */
  function isEmptyImageOnlyContent(content) {
    const text = typeof content === 'string' ? content.trim() : '';
    return text === '' || text === '(图片分析)';
  }

  function switchConv(id) {
    // Attachments belong to the turn they were staged for, not to the session.
    clearComposerAttachments();
    knowledgeBaseDraft = null;
    state.activeId = id;
    persist();
    navigateTo('/c/' + id);
  }
  window.__switchConv = switchConv;

  async function startNewSession() {
    if (state.isStreaming) stopStreaming();
    clearComposerAttachments();
    knowledgeBaseDraft = null;
    state.activeId = null;
    await window.HLabsStorage.setSetting('activeConversationId', null);
    if (location.pathname !== '/') history.pushState(null, '', '/');
    applyLayout('welcome');
    renderHistory();
    renderMessages();
    updateSendBtn();
  }
  window.__startNewSession = startNewSession;

  async function deleteConv(id) {
    const target = state.conversations.find((c) => c.id === id);
    const title = target?.title || id;
    if (!window.confirm(t('app.confirmDeleteConv', { title }))) return;
    if (state.activeId === id && state.isStreaming && state.appMode === 'chat') {
      stopStreaming();
    }
    const wasActive = state.activeId === id;
    deletedConversationIds.add(id);
    dirtyConversationIds.delete(id);
    dirtyObjects.delete(id);
    await persist({ immediate: true });
    try {
      await window.HLabsStorage.deleteConversation(id);
    } catch {
      // Storage refused the delete (quota / blocked upgrade tx): roll back so
      // the conversation does not silently reappear after a reload while the
      // UI already forgot it.
      deletedConversationIds.delete(id);
      invalidateConvIndex();
      renderHistory();
      showToast(t('app.deleteFailed'));
      return;
    }
    deletedConversationIds.delete(id);
    if (state.pinnedChats.some((pin) => pin.id === id)) await togglePin({ id });
    state.conversations = state.conversations.filter((c) => c.id !== id);
    invalidateConvIndex();
    if (wasActive) {
      if (state.conversations.length) {
        state.activeId = state.conversations[0].id;
        persist();
        navigateTo('/c/' + state.activeId);
      } else {
        state.activeId = null;
        persist();
        navigateTo('/');
      }
      return;
    }
    persist();
    renderHistory();
  }

  function ensureConv() {
    return getConv() || newConv();
  }

  /**
   * The folder binding a conversation carries into Chat. It is intentionally
   * plain data (id/name/path) so IndexedDB persistence and backup carry it like
   * any other conversation field; the folder list itself lives in localStorage.
   */
  function knowledgeBaseForConversation(conv) {
    const kb = conv && conv.knowledgeBase;
    if (!kb || typeof kb !== 'object') return null;
    const id = typeof kb.id === 'string' ? kb.id.trim() : '';
    const path = typeof kb.path === 'string' ? kb.path.trim() : '';
    if (id === '' || path === '') return null;
    const rawName = typeof kb.name === 'string' ? kb.name.trim() : '';
    const fallbackName = path.split(/[\\/]/).filter(Boolean).pop() || path;
    return { id, name: rawName || fallbackName, path };
  }

  /** What the context bar should show: pending pick on welcome, else the live conversation. */
  function knowledgeBaseForUi() {
    if (state.mode === 'welcome' && knowledgeBaseDraft) return knowledgeBaseDraft;
    return knowledgeBaseForConversation(getConv());
  }

  /**
   * Enter knowledge-base Chat WITHOUT creating an empty conversation or
   * navigating away from the real welcome screen. The folder is attached to
   * the first message this new conversation sends, preserving the original
   * welcome layout, logo, greeting and starter prompts until then.
   */
  async function enterKnowledgeBaseWelcome(kb) {
    const normalized = knowledgeBaseForConversation({ knowledgeBase: kb });
    if (!normalized || !state.storageReady) return;
    await startNewSession();
    knowledgeBaseDraft = normalized;
    chatKbUi?.sync();
    showToast(t('app.chatKbConnected', { name: normalized.name }));
    requestAnimationFrame(() => dom.inputContent?.focus());
  }

  /** From the context bar: welcome changes the pending folder, a live chat rebinds itself. */
  function bindKnowledgeBaseToCurrentConversation(kb) {
    const normalized = knowledgeBaseForConversation({ knowledgeBase: kb });
    if (!normalized) return;
    const conv = state.mode === 'welcome' ? null : getConv();
    if (!conv) {
      void enterKnowledgeBaseWelcome(kb);
      return;
    }
    if (state.isStreaming) stopStreaming();
    conv.knowledgeBase = normalized;
    markDirty(conv);
    void persist();
    chatKbUi?.sync();
    showToast(t('app.chatKbConnected', { name: normalized.name }));
    dom.inputContent?.focus();
  }

  /** Leave knowledge-base mode for this conversation without deleting history. */
  function clearKnowledgeBaseFromCurrentConversation() {
    if (state.mode === 'welcome' && knowledgeBaseDraft) {
      knowledgeBaseDraft = null;
      chatKbUi?.sync();
      return;
    }
    const conv = getConv();
    if (!conv || !conv.knowledgeBase) return;
    if (state.isStreaming) stopStreaming();
    delete conv.knowledgeBase;
    markDirty(conv);
    void persist();
    chatKbUi?.sync();
    showToast(t('app.chatKbUnbound'));
  }

  function retryConversation(conv, targetMsg) {
    // Only a user turn is required. A failed turn whose upstream produced no
    // text persists no assistant message (there is nothing to keep), so the
    // old `length < 2` guard left its retry button visible but inert — the
    // exact failure this button exists to recover from.
    if (!conv || !Array.isArray(conv.messages) || conv.messages.length === 0) return;
    if (state.isStreaming) {
      showToast(t('app.stopGenFirst'));
      return;
    }
    let idx;
    if (targetMsg) {
      const targetIdx = conv.messages.indexOf(targetMsg);
      if (targetIdx < 0) return;
      idx = targetIdx;
      while (idx >= 0 && conv.messages[idx].role !== 'user') idx--;
      if (idx < 0) return;
    } else {
      idx = lastUserIdx(conv.messages);
    }
    if (idx < 0) return;
    // Regenerating from a message that is not the last one DROPS every turn
    // after it (the slice below) — with no undo and no branch to recover from,
    // and the deletion is persisted and then synced to the other device. It
    // used to happen silently on a single click of a button that sits next to
    // "copy" in the same row. Ask first; the proper fix (keep the old answer as
    // a candidate version) is tracked as the edit/branch work item.
    const dropsLater = idx < conv.messages.length - 1;
    if (dropsLater && typeof window.confirm === 'function') {
      if (!window.confirm(t('app.retryDropsLater'))) return;
    }
    conv.messages = conv.messages.slice(0, idx + 1);
    markDirty(conv);
    persist();
    renderMessages();
    doSend(undefined, { reuseLastUser: true });
  }

  // ═══════════════════════════════════════════════════════════════════
  //  USAGE & COST
  //
  //  Token counts come from the upstream (`done.usage`); prices come from
  //  /api/pricing, which reads the public models.dev catalog server-side. Both
  //  are best-effort: a provider that reports nothing, or a model the catalog
  //  does not price, shows tokens and no money rather than a made-up figure.
  // ── 已拆分至 js/usage-cost.js：上下文经 init() 桥接，此处保留同名薄委托，调用点零改动 ──
  // ═══════════════════════════════════════════════════════════════════
  const usageCost = window.HLabsUsageCost;
  usageCost.init({ state, t, escapeHtml, escapeAttr, authHeaders });
  const recordUsage = (...args) => usageCost.recordUsage(...args);
  const appendUsageNote = (...args) => usageCost.appendUsageNote(...args);
  const loadModelPrices = (...args) => usageCost.loadModelPrices(...args);
  const usageTotals = (...args) => usageCost.usageTotals(...args);
  const renderUsagePanel = (...args) => usageCost.renderUsagePanel(...args);
  const setCustomPrice = (...args) => usageCost.setCustomPrice(...args);
  const resetUsageStats = (...args) => usageCost.resetUsageStats(...args);

  // ═══════════════════════════════════════════════════════════════════
  //  PROJECTS (= folders)
  //
  //  A project carries a standing system prompt and a set of bound KB
  //  documents. The sidebar select picks the *active* folder (it filters
  //  history and seeds new conversations); the settings panel edits it.
  //  The rules worth testing live in /js/project.js.
  // ═══════════════════════════════════════════════════════════════════
  const projectRules = window.HLabsProject || {};
  const DEFAULT_PROJECT_ID = window.HLabsStorage?.DEFAULT_PROJECT_ID || 'default-project';

  function activeProject() {
    return state.projects.find((project) => project.id === state.activeProjectId) || null;
  }

  /** The project a conversation belongs to, falling back to the active folder. */
  function projectForConversation(conversation) {
    const id = conversation?.projectId || state.activeProjectId;
    return state.projects.find((project) => project.id === id) || null;
  }

  async function reloadProjects() {
    if (!window.HLabsStorage?.listProjects) return;
    state.projects = await window.HLabsStorage.listProjects().catch(() => state.projects);
    // A project deleted on another device (or in another tab) must not leave the
    // active id pointing at nothing — history would just look empty.
    if (!state.projects.some((project) => project.id === state.activeProjectId)) {
      state.activeProjectId = DEFAULT_PROJECT_ID;
    }
  }

  function projectLabel(project) {
    if (!project) return t('store.untitledProject');
    return project.id === DEFAULT_PROJECT_ID
      ? t('store.defaultProjectName')
      : project.name || t('store.untitledProject');
  }

  function renderProjectBar() {
    if (!dom.projectSelect) return;
    const options = state.projects.map(
      (project) =>
        `<option value="${escapeAttr(project.id)}">${escapeHtml(projectLabel(project))}</option>`
    );
    options.push(`<option value="__new__">${escapeHtml(t('app.projectNew'))}</option>`);
    options.push(`<option value="__manage__">${escapeHtml(t('app.projectManage'))}</option>`);
    dom.projectSelect.innerHTML = options.join('');
    dom.projectSelect.value = state.activeProjectId;
    document.getElementById('current-project-name').textContent =
      state.activeProjectId === DEFAULT_PROJECT_ID
        ? ''
        : dom.projectSelect.selectedOptions[0]?.textContent || '';
    const other = document.getElementById('other-projects');
    if (other) {
      other.replaceChildren();
      for (const project of state.projects) {
        if (project.id === state.activeProjectId) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.append(document.querySelector('.project-bar-icon').cloneNode(true));
        const label = document.createElement('span');
        label.textContent = projectLabel(project);
        button.title = label.textContent;
        button.append(label);
        const group = document.createElement('div');
        group.dataset.projectId = project.id;
        group.append(button);
        other.append(group);
        // A small preview of recent titles without loading message bodies.
        if (other.childElementCount <= 5) {
          void window.HLabsStorage.listConversationHeaders(project.id, 3, 0)
            .then((rows) => {
              if (!group.isConnected) return;
              for (const row of rows) {
                if (!row.title) continue;
                const item = document.createElement('button');
                item.dataset.conversationId = row.id;
                item.title = row.title;
                const title = document.createElement('span');
                title.textContent = row.title;
                item.append(title);
                group.append(item);
              }
            })
            .catch(() => {});
        }
      }
    }
  }

  async function createProject() {
    const saved = await window.HLabsStorage.saveProject({
      name: t('store.untitledProject'),
      instructions: '',
      kbDocIds: [],
    });
    await reloadProjects();
    await switchProject(saved.id);
    // Drop the user straight into the name field: this is the only moment they
    // are thinking about what the folder is for.
    const nameInput = document.getElementById('project-name');
    if (nameInput) {
      nameInput.focus();
      nameInput.select();
    }
    showToast(t('app.projectCreated'));
    return saved;
  }

  async function switchProject(projectId) {
    if (!projectId) return;
    state.activeProjectId = projectId;
    await window.HLabsStorage.setSetting('activeProjectId', projectId).catch(() => {});
    if (state.activeProjectId !== projectId) return;
    // Keep the open conversation only if it belongs to the folder we switched to;
    // otherwise the main pane would show a chat the filtered sidebar no longer
    // lists.
    const open = getConv();
    if (open && (open.projectId || DEFAULT_PROJECT_ID) !== projectId) {
      state.activeId = null;
      applyLayout('welcome');
      renderMessages();
    }
    renderProjectBar();
    renderProjectPanel();
    await refreshHistory();
  }

  function projectPanel() {
    return document.querySelector('.settings-panel[data-panel="projects"]');
  }

  function renderProjectPanel() {
    const panel = projectPanel();
    if (!panel) return;
    const project = activeProject();
    const draft = projectRules.normalizeDraft
      ? projectRules.normalizeDraft(project || {})
      : {
          name: project?.name || '',
          instructions: project?.instructions || '',
          kbDocIds: project?.kbDocIds || [],
        };
    const isDefault = project?.id === DEFAULT_PROJECT_ID;
    const nameInput = panel.querySelector('#project-name');
    // The default folder is a real folder — it holds every pre-existing chat —
    // so its instructions/KB are editable. Only deletion is refused (by storage),
    // and its name stays the localized label rather than an empty field.
    nameInput.value = isDefault ? '' : draft.name;
    nameInput.disabled = isDefault;
    nameInput.placeholder = isDefault
      ? t('store.defaultProjectName')
      : t('app.projectNamePlaceholder');
    const instructions = panel.querySelector('#project-instructions');
    instructions.value = draft.instructions;
    panel.querySelector('#project-instructions-count').textContent =
      `${instructions.value.length} / 10000`;
    panel.querySelector('#project-context-hint').textContent = projectRules.hasContext?.(project)
      ? t('app.projectContextOn')
      : t('app.projectContextOff');
    const deleteBtn = panel.querySelector('#project-delete');
    if (deleteBtn) deleteBtn.disabled = isDefault;
  }

  async function saveProjectFromPanel() {
    const panel = projectPanel();
    const project = activeProject();
    if (!panel || !project) return;
    const raw = {
      name: panel.querySelector('#project-name').value,
      instructions: panel.querySelector('#project-instructions').value,
      // Documents are edited in the knowledge drawer; leave the binding as it is.
      kbDocIds: project.kbDocIds || [],
    };
    const draft = projectRules.normalizeDraft
      ? projectRules.normalizeDraft(raw)
      : { name: raw.name.trim(), instructions: raw.instructions.trim(), kbDocIds: raw.kbDocIds };
    // The default folder keeps its fixed localized label; an empty field there
    // means "leave the name alone", not "rename to nothing".
    const name = project.id === DEFAULT_PROJECT_ID ? project.name : draft.name;
    if (project.id !== DEFAULT_PROJECT_ID && !name) {
      showToast(t('app.projectNameRequired'));
      return;
    }
    await window.HLabsStorage.saveProject({ ...project, ...draft, name });
    await reloadProjects();
    renderProjectBar();
    renderProjectPanel();
    showToast(t('app.projectSaved'));
  }

  async function deleteActiveProject() {
    const project = activeProject();
    if (!project || project.id === DEFAULT_PROJECT_ID) return;
    if (!window.confirm(t('app.projectDeleteConfirm', { name: projectLabel(project) }))) return;
    try {
      await window.HLabsStorage.deleteProject(project.id);
    } catch {
      showToast(t('app.projectDeleteDefaultDenied'));
      return;
    }
    await reloadProjects();
    await switchProject(DEFAULT_PROJECT_ID);
    showToast(t('app.projectDeleted'));
  }

  function applyPromptToComposer(text) {
    if (!dom.inputContent) return;
    dom.inputContent.textContent = text;
    dom.inputContent.dispatchEvent(new Event('input', { bubbles: true }));
    dom.inputContent.focus();
    // Caret to the end so the user continues writing where the prompt stops.
    const range = document.createRange();
    range.selectNodeContents(dom.inputContent);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function renderPins() {
    const list = document.getElementById('pin-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.pinnedChats.length) {
      list.textContent = t('ui.emptyPins');
      return;
    }
    for (const pin of state.pinnedChats) {
      const row = document.createElement('div');
      const open = document.createElement('button');
      open.textContent = state.conversations.find((c) => c.id === pin.id)?.title || pin.title;
      open.onclick = () => switchConv(pin.id);
      const remove = document.createElement('button');
      remove.title = t('ui.unpin');
      remove.setAttribute('aria-label', remove.title);
      remove.textContent = '×';
      remove.onclick = () => togglePin(pin);
      row.append(open, remove);
      list.append(row);
    }
  }

  async function togglePin(conv) {
    const pins = state.pinnedChats.filter((item) => item.id !== conv.id);
    const adding = pins.length === state.pinnedChats.length;
    if (adding) pins.unshift({ id: conv.id, title: conv.title });
    try {
      await window.HLabsStorage.setSetting('pinnedChats', pins);
    } catch {
      showToast(t('ui.pinError'));
      return;
    }
    state.pinnedChats = pins;
    const toggle = document.querySelector('[aria-controls="pin-list"]');
    if (adding && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    renderHistory();
  }

  function renderHistory(...args) {
    updateTopBar();
    return drawHistory(...args);
  }

  const {
    renderHistory: drawHistory,
    refreshHistory,
    loadMoreHistory,
  } = window.HLabsHistoryList.create({
    state,
    list: dom.historyList,
    togglePin,
    renderPins,
    newChatButton: dom.newChatBtn,
    pageSize: HISTORY_PAGE_SIZE,
    invalidateConvIndex,
    switchConv,
    exportConversation,
    deleteConv,
    markDirty,
    persist,
    showToast,
  });
  window.__refreshHistory = refreshHistory;
  window.__loadMoreHistory = loadMoreHistory;

  /** Centered welcome screen. The persistent top capsule is the only mode switch. */
  function greeting() {
    const name = String(state.profile?.nickname || '').trim();
    return name ? t('app.greeting', { name }) : t('app.welcomeTitle');
  }

  function welcomeScreenHtml() {
    const needsSetup = !hasUsableModel();
    const setupCard = needsSetup
      ? `
        <div class="setup-wizard" role="region" aria-label="${window.HLabsUtils.t('app.setupTitle')}">
          <span class="setup-eyebrow">${window.HLabsUtils.t('app.setupEyebrow')}</span>
          <div class="setup-title">${window.HLabsUtils.t('app.setupTitle')}</div>
          <div class="setup-hint">${window.HLabsUtils.t('app.setupHint')}</div>
          <div class="setup-actions">
            <button type="button" class="setup-connect-btn">${window.HLabsUtils.t('app.setupConnectAction')}</button>
          </div>
          <p class="setup-footnote">${window.HLabsUtils.t('app.setupProvidersSummary')}</p>
        </div>`
      : '';
    return `
      <div class="welcome">
        <div class="welcome-head">
          <h1>${escapeHtml(greeting())}</h1>
        </div>
        ${setupCard}
      </div>
    `;
  }

  // Model/provider settings panel extracted to /js/model-settings-ui.js.
  const modelSettingsUi = window.HLabsModelSettingsUi;
  modelSettingsUi.init({
    state,
    t,
    escapeHtml,
    escapeAttr,
    authHeaders,
    showToast,
    openSettingsModal,
    closeSettingsModal,
    applyModelSettings,
    updateModelDependentUI,
    refreshWelcomeSetup,
    initModelSelector,
    renderModeControlMenu,
    dom,
  });
  function getModelProviderConfig(modelId) {
    return modelSettingsUi.getModelProviderConfig(modelId);
  }
  function contextWindowFor(modelId) {
    return modelSettingsUi.contextWindowFor(modelId);
  }
  function getModelSettings() {
    return modelSettingsUi.getModelSettings();
  }
  function renderModelSettings() {
    return modelSettingsUi.renderModelSettings();
  }
  function enrichConfiguredModels() {
    return modelSettingsUi.enrichConfiguredModels();
  }
  const messageListUi = window.HLabsMessageListUi;
  // ═══════════════════════════════════════════════════════════════════
  //  ATTACHMENTS
  // ═══════════════════════════════════════════════════════════════════
  // Downscale images to ≤1568px JPEG ~0.85 before IndexedDB/API so 4MB photos
  // don't bloat storage. Falls back to the original file on any failure.
  function compressImageToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          URL.revokeObjectURL(url);
          const maxEdge = 1568;
          const scale = Math.min(1, maxEdge / Math.max(img.width || 1, img.height || 1));
          const width = Math.max(1, Math.round((img.width || 1) * scale));
          const height = Math.max(1, Math.round((img.height || 1) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no 2d context');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  // 文档附件（PDF/DOCX）与纯文本附件共用的文本预算：与服务端
  // MAX_TEXT_ATTACHMENT_CHARS / MAX_TOTAL_TEXT_ATTACHMENT_CHARS 同值，前端
  // 预截断避免超限 400；最终仍由服务端的上下文预算裁剪兜底。
  const DOC_ATTACHMENT_CHARS = 60_000;
  const DOC_ATTACHMENT_TOTAL_CHARS = 120_000;

  /**
   * Parse one document attachment in the background and fill its placeholder
   * entry in place. The entry shows 「解析中…」 until this resolves; if the
   * user removed it meanwhile the result is discarded.
   */
  async function parseDocumentAttachment(file, item) {
    const removeParsed = () => {
      const idx = state.textAttachments.indexOf(item);
      if (idx >= 0) state.textAttachments.splice(idx, 1);
    };
    try {
      const raw = await window.HLabsAttachments.extractText(file);
      if (!state.textAttachments.includes(item)) return;
      const text = String(raw || '');
      if (!text.trim()) {
        // 无文本层（典型：扫描版 PDF）——复用 KB 的那句话，移除占位条目。
        removeParsed();
        showToast(t('app.kbNoText'));
        renderAttachments();
        updateSendBtn();
        return;
      }
      const usedByOthers = state.textAttachments.reduce(
        (sum, it) => sum + (it === item ? 0 : it.content.length),
        0
      );
      const remaining = Math.max(0, DOC_ATTACHMENT_TOTAL_CHARS - usedByOthers);
      if (!remaining) {
        removeParsed();
        showToast(t('app.attachLimit'));
        renderAttachments();
        updateSendBtn();
        return;
      }
      const content = text.slice(0, Math.min(DOC_ATTACHMENT_CHARS, remaining));
      item.content = content;
      item.truncated = content.length < text.length;
      item.parsing = false;
      if (item.truncated) showToast(t('app.fileTruncated', { name: file.name }));
      renderAttachments();
      updateSendBtn();
    } catch (err) {
      console.warn('document attachment parse failed', err);
      if (!state.textAttachments.includes(item)) return;
      removeParsed();
      showToast(window.HLabsUtils.t('app.docParseFailed', { name: file.name }));
      renderAttachments();
      updateSendBtn();
    }
  }

  function readMediaUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  const isVideo = (item) => item.mimeType?.startsWith('video/');

  function mediaAllowed(images, video) {
    const inputs = currentMeta()?.inputTypes;
    if (video && !inputs?.includes('video')) {
      showToast(t('app.modelNoVideo'));
      return false;
    }
    if (images?.length && !inputs?.includes('image')) {
      showToast(t('app.modelNoImage'));
      return false;
    }
    return true;
  }

  async function handleFiles(files) {
    if (!files) return;
    const textExtensions =
      /\.(txt|md|markdown|json|csv|js|mjs|cjs|ts|tsx|jsx|html|css|py|java|go|rs|sh|ya?ml|toml|xml|sql)$/i;
    // Document attachments parse in parallel after the loop; their placeholder
    // entries are visible (「解析中…」) the moment the files are picked.
    const docParseJobs = [];
    for (const f of Array.from(files)) {
      if (f.type.startsWith('video/')) {
        if (!mediaAllowed([], f)) continue;
        if (
          !['video/mp4', 'video/webm'].includes(f.type) ||
          !f.size ||
          f.size > 10 * 1024 * 1024 ||
          state.attachments.some(isVideo)
        ) {
          showToast(t('app.videoHelp'));
          continue;
        }
        const base64 = await readMediaUrl(f).catch(() => null);
        if (!base64 || state.attachments.some(isVideo)) {
          showToast(t('app.videoHelp'));
          continue;
        }
        state.attachments.push({ base64, name: f.name, mimeType: f.type });
        continue;
      }
      if (f.type.startsWith('image/')) {
        if (!mediaAllowed([f])) continue;
        if (state.attachments.filter((a) => !isVideo(a)).length >= 4) {
          showToast(t('app.max4Images'));
          continue;
        }
        if (f.size > 4 * 1024 * 1024) {
          showToast(t('app.imgMax4MB'));
          continue;
        }
        const base64 = await compressImageToDataUrl(f).catch(() => readMediaUrl(f));
        const detectedMime = /^data:([^;]+);/.exec(base64 || '')?.[1] || 'image/jpeg';
        state.attachments.push({ base64, name: f.name, mimeType: detectedMime });
        continue;
      }
      // PDF/DOCX：客户端解析出文本后作为附件直接给模型读（ChatGPT 式）。
      if (/\.(pdf|docx)$/i.test(f.name) || f.type === 'application/pdf') {
        if (state.textAttachments.length >= 5) {
          showToast(t('app.max5Files'));
          continue;
        }
        const maxBytes = 30 * 1024 * 1024;
        if (f.size > maxBytes) {
          showToast(`${window.HLabsUtils.t('app.kbFileTooLarge', { name: f.name })}`);
          continue;
        }
        const placeholder = {
          name: f.name,
          mimeType: f.type || 'application/pdf',
          content: '',
          parsing: true,
        };
        state.textAttachments.push(placeholder);
        docParseJobs.push(parseDocumentAttachment(f, placeholder));
        renderAttachments();
        updateSendBtn();
        continue;
      }
      if (!textExtensions.test(f.name)) {
        showToast(`${window.HLabsUtils.t('app.unsupportedFormat', { name: f.name })}`);
        continue;
      }
      if (state.textAttachments.length >= 5) {
        showToast(t('app.max5Files'));
        continue;
      }
      if (f.size > 1024 * 1024) {
        showToast(`${window.HLabsUtils.t('app.fileMax1MB', { name: f.name })}`);
        continue;
      }
      const raw = await f.text();
      const currentTotal = state.textAttachments.reduce(
        (sum, item) => sum + item.content.length,
        0
      );
      const remaining = Math.max(0, DOC_ATTACHMENT_TOTAL_CHARS - currentTotal);
      if (!remaining) {
        showToast(t('app.attachLimit'));
        continue;
      }
      const content = raw.slice(0, Math.min(DOC_ATTACHMENT_CHARS, remaining));
      const truncated = content.length < raw.length;
      state.textAttachments.push({
        name: f.name,
        mimeType: f.type || 'text/plain',
        content,
        truncated,
      });
      if (truncated) showToast(t('app.fileTruncated', { name: f.name }));
    }
    if (docParseJobs.length) await Promise.all(docParseJobs);
    renderAttachments();
    updateSendBtn();
  }

  function renderAttachments() {
    dom.attachmentPreview.innerHTML = '';
    if (!state.attachments.length && !state.textAttachments.length) {
      dom.attachmentPreview.style.display = 'none';
      return;
    }
    dom.attachmentPreview.style.display = 'flex';
    state.attachments.forEach((att, i) => {
      const div = document.createElement('div');
      div.className = 'attachment-item';
      const video = isVideo(att);
      const image = document.createElement(video ? 'video' : 'img');
      if (video) {
        image.muted = true;
        image.preload = 'metadata';
        div.classList.add('has-video');
      }
      image.src = att.base64;
      image.title = image.alt = att.name || '';
      const removeButton = document.createElement('button');
      removeButton.className = 'attachment-remove';
      removeButton.type = 'button';
      removeButton.title = t(video ? 'app.removeVideo' : 'app.removeImg');
      removeButton.setAttribute('aria-label', removeButton.title);
      removeButton.textContent = '×';
      removeButton.addEventListener('click', () => {
        state.attachments.splice(i, 1);
        renderAttachments();
        updateSendBtn();
      });
      div.append(image, removeButton);
      dom.attachmentPreview.appendChild(div);
    });
    state.textAttachments.forEach((att, i) => {
      const div = document.createElement('div');
      div.className = 'attachment-item attachment-file';
      const label = document.createElement('span');
      const badge = att.parsing
        ? `<small>${t('app.docParsing')}</small>`
        : att.truncated
          ? `<small>${t('app.truncated')}</small>`
          : '';
      label.innerHTML = `<strong>${escapeHtml(att.name)}</strong>${badge}`;
      const removeButton = document.createElement('button');
      removeButton.className = 'attachment-remove';
      removeButton.type = 'button';
      removeButton.title = t('app.removeFile');
      removeButton.setAttribute('aria-label', t('app.removeFile'));
      removeButton.textContent = '×';
      removeButton.addEventListener('click', () => {
        state.textAttachments.splice(i, 1);
        renderAttachments();
        updateSendBtn();
      });
      div.append(label, removeButton);
      dom.attachmentPreview.appendChild(div);
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  const buildKbRefsElement = window.HLabsAttachments.buildKbRefsElement;

  //  INPUT
  // ═══════════════════════════════════════════════════════════════════
  function isActiveStreamLocked() {
    return !!state.isStreaming;
  }

  function updateSendBtn() {
    const raw = readComposerText(dom.inputContent);
    const hasText = raw.length > 0;
    // 「解析中…」的文档附件还没有内容：它们不能把发送键点亮。
    const hasImg =
      state.attachments.length > 0 || state.textAttachments.some((item) => !item.parsing);
    if (isActiveStreamLocked()) {
      // Stop button while the active conversation is streaming
      dom.sendBtn.disabled = false;
      dom.sendBtn.classList.add('is-stop');
      dom.sendBtn.title = t('app.stopGenerate');
    } else {
      dom.sendBtn.classList.remove('is-stop');
      dom.sendBtn.title = t('app.send');
      dom.sendBtn.disabled = !(hasText || hasImg);
    }
  }

  function stopStreaming() {
    if (state.abortController) {
      state.abortController.abort();
    }
    state.isStreaming = false;
    updateSendBtn();
  }

  // ─── Composer tool / mode menus ────────────────────────────────────────
  function initChipStates() {
    updateChipStates();
  }

  function paintDepth(depth) {
    const depths = allowedDepths();
    const label = depthLabel(depth);
    const caption = document.getElementById('depth-caption');
    if (caption) {
      const text = depths.length > 1 ? label : '';
      if (caption.textContent !== text) {
        caption.textContent = text;
        if (
          typeof caption.animate === 'function' &&
          !window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ) {
          caption.animate(
            [
              { opacity: 0.2, transform: 'translateY(4px) scale(0.94)' },
              { opacity: 1, transform: 'translateY(-0.5px) scale(1.04)', offset: 0.55 },
              { opacity: 1, transform: 'translateY(0) scale(0.99)', offset: 0.8 },
              { opacity: 1, transform: 'translateY(0) scale(1)' },
            ],
            { duration: 460, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
          );
        }
      }
    }
    const menu = dom.modeControlMenu;
    if (!menu || menu.dataset.view !== 'root') return;
    const detail = menu.querySelector('small');
    if (detail) detail.textContent = label;
    const slider = menu.querySelector('input[type=range]');
    if (slider) {
      slider.setAttribute('aria-valuetext', label);
      slider.closest('.depth-scale').classList.toggle('at-maximum', depth === depths.at(-1));
    }
  }

  function updateChipStates() {
    paintDepth(state.thinkingDepth);
    if (dom.modeControlLabel) {
      const name = modelDisplayLabel(state.model);
      dom.modeControlLabel.textContent = name;
      dom.modeControlLabel.title = name;
    }
    if (dom.modeControlMenu && !dom.modeControlMenu.hidden) {
      renderModeControlMenu(dom.modeControlMenu.dataset.view || 'root');
    }
  }

  function depthLabel(value) {
    const key = {
      none: 'app.depthNone',
      minimal: 'app.depthMinimal',
      low: 'app.depthLow',
      medium: 'app.depthMedium',
      high: 'app.depthHigh',
      xhigh: 'app.depthXHigh',
      max: 'app.depthMax',
    }[value];
    return key ? t(key) : t('app.depthHigh');
  }

  function modelDisplayLabel(modelId) {
    return (
      state.modelList.find((model) => model.id === modelId)?.displayName ||
      modelId ||
      t('app.modelLabel')
    );
  }

  // Composer choices are local UI state. Commit each discrete step synchronously
  // so a reload cannot race an IndexedDB write or change Code's shared effort.
  const chatEffortsKey = 'hlabs_chat_efforts';
  const effortKey = (providerId, modelId) => JSON.stringify([providerId, modelId]);
  function readChatEfforts() {
    try {
      const value = JSON.parse(localStorage.getItem(chatEffortsKey));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // An unreadable preference must not block the composer.
    }
    return {};
  }

  function allowedDepths(modelId) {
    const id = modelId || state.model;
    const model = state.modelList.find((item) => item.id === id) || null;
    return window.HLabsUtils.thinkingDepthsFor(model);
  }

  function normalizeDepthForModel(modelId, depth) {
    const model = state.modelList.find((item) => item.id === modelId) || null;
    return window.HLabsUtils.normalizeThinkingDepth(model, depth);
  }

  /**
   * The welcome card is painted once, before a model exists. Configuring one
   * updates the composer through rebuildModelList but used to leave the
   * "三步开始" card in place until the next full render.
   */
  function refreshWelcomeSetup() {
    window.HLabsProfile?.refresh?.(state.profile);
    if (!dom.messages?.querySelector('.welcome')) return;
    const conv = getConv();
    if (conv && Array.isArray(conv.messages) && conv.messages.length > 0) return;
    renderMessages();
    syncComposerAvailability();
  }

  function hasUsableModel() {
    return (state.modelList || []).some((model) => model.available !== false);
  }

  /**
   * A first-time visitor should see one way forward, not a composer full of
   * dead controls. On the welcome screen the composer stands down entirely;
   * an existing conversation without a model keeps a single, compact connect
   * action in its place.
   */
  function syncComposerAvailability() {
    const hasModel = hasUsableModel();
    const inputArea = dom.inputArea;
    const main = document.getElementById('main-area');
    if (inputArea) {
      const showLockedBar = !hasModel && !main?.classList.contains('welcome-layout');
      inputArea.hidden = !hasModel && main?.classList.contains('welcome-layout');
      inputArea.classList.toggle('is-locked', showLockedBar);
      inputArea.querySelector('.input-wrapper')?.classList.toggle('is-locked', showLockedBar);
    }
    const lock = document.getElementById('composer-lock');
    if (lock) lock.hidden = hasModel;
    dom.inputContent.setAttribute('contenteditable', hasModel ? 'true' : 'false');
    dom.inputContent.setAttribute('aria-disabled', hasModel ? 'false' : 'true');
    if (!hasModel) {
      dom.inputContent.setAttribute('placeholder', t('app.composerLockedTitle'));
    } else {
      dom.inputContent.setAttribute('placeholder', t('ui.inputPlaceholder'));
    }
  }

  function currentMeta() {
    return state.modelList.find((m) => m.id === state.model) || null;
  }

  // Recompute chip availability based on the chosen model's capabilities
  function updateModelDependentUI() {
    const meta = currentMeta();
    state.thinkingDepth = normalizeDepthForModel(state.model, meta?.chatEffort);
    if (dom.fileInput) {
      const documents = dom.fileInput.accept.split(',').filter((v) => v.startsWith('.'));
      dom.fileInput.accept = [
        ...(meta?.inputTypes?.includes('image') ? ['image/*'] : []),
        ...(meta?.inputTypes?.includes('video') ? ['video/mp4', 'video/webm'] : []),
        ...documents,
      ].join(',');
    }
    updateChipStates();
    syncComposerAvailability();
  }

  /**
   * Paint the composer's search toggle from `state.webSearch.enabled`.
   *
   * One source of truth: the settings panel writes the same value, and both
   * repaint from it, so the button and the panel can never claim different
   * things about whether the next turn will search.
   */
  function renderSearchToggle() {
    const on = Boolean(state.webSearch?.enabled);
    if (dom.searchToggleBtn) {
      dom.searchToggleBtn.setAttribute('aria-pressed', String(on));
      dom.searchToggleBtn.setAttribute('aria-checked', String(on));
      dom.searchToggleBtn.classList.toggle('is-on', on);
    }
    if (dom.searchActiveBtn) {
      dom.searchActiveBtn.hidden = !on;
      dom.searchActiveBtn.setAttribute('aria-pressed', String(on));
      dom.searchActiveBtn.classList.toggle('is-on', on);
    }
    if (dom.searchToggleLabel) dom.searchToggleLabel.textContent = t('ui.searchToggle');
    renderToolsMenu();
  }

  /** Flip web search from the composer; persists like the settings panel does. */
  async function toggleWebSearchFromComposer() {
    if (!state.webSearch)
      state.webSearch = {
        enabled: false,
        mode: 'auto',
        provider: 'auto',
        clarify: true,
        apiKey: '',
      };
    state.webSearch.enabled = !state.webSearch.enabled;
    if (!state.webSearch.enabled && state.deepResearch?.armed) {
      state.deepResearch.armed = false;
      renderResearchToggle();
    }
    renderSearchToggle();
    try {
      await window.HLabsStorage.setSetting('webSearch', state.webSearch);
    } catch {
      // Persisting is best-effort: the toggle still applies to this session,
      // and the settings panel remains the place that reports a write failure.
    }
  }

  function closeComposerMenus() {
    if (dom.modeControlMenu) {
      dom.modeControlMenu.hidden = true;
      dom.modeControlMenu.classList.remove('submenu-active');
    }
    if (dom.toolsMenu) dom.toolsMenu.hidden = true;
    dom.toolsBtn?.setAttribute('aria-expanded', 'false');
    dom.modeControlBtn?.setAttribute('aria-expanded', 'false');
  }

  // ─── Deep research (armed toggle + preset) ────────────────────────────
  /** Paint the armed pill from `state.deepResearch.armed` (hidden until armed). */
  function renderResearchToggle() {
    const armed = Boolean(state.deepResearch?.armed);
    if (dom.researchModeBtn) {
      dom.researchModeBtn.hidden = !armed;
      dom.researchModeBtn.setAttribute('aria-pressed', String(armed));
      dom.researchModeBtn.classList.toggle('is-on', armed);
    }
    document.getElementById('tools-menu-research')?.setAttribute('aria-checked', String(armed));
  }

  async function persistResearchPreset() {
    try {
      await window.HLabsStorage.setSetting('deepResearch', {
        preset: state.deepResearch?.preset || 'deep',
      });
    } catch {
      // Best-effort, same contract as the search toggle: the session keeps it.
    }
  }

  function setResearchPreset(preset) {
    if (preset !== 'quick' && preset !== 'deep') return;
    if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
    state.deepResearch.preset = preset;
    void persistResearchPreset();
  }

  function toggleDeepResearchArmed() {
    if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
    state.deepResearch.armed = !state.deepResearch.armed;
    renderResearchToggle();
  }

  function renderToolsMenu() {
    if (!dom.toolsMenu) return;
    const researchItem = dom.toolsMenu.querySelector('#tools-menu-research');
    if (!researchItem) return;
    // Arming research opts in to a single networked turn, even if normal search is off.
    researchItem.disabled = false;
    researchItem.title = '';
    researchItem.setAttribute('aria-checked', String(Boolean(state.deepResearch?.armed)));
  }

  function openToolsMenu() {
    if (!dom.toolsMenu) return;
    const alreadyOpen = !dom.toolsMenu.hidden;
    closeComposerMenus();
    if (alreadyOpen) return;
    renderToolsMenu();
    dom.toolsMenu.hidden = false;
    dom.toolsBtn?.setAttribute('aria-expanded', 'true');
  }

  function renderModeControlMenu(view = 'root') {
    if (!dom.modeControlMenu) return;
    dom.modeControlMenu.dataset.view = view;
    dom.modeControlMenu.classList.toggle('submenu-active', view !== 'root');

    if (view === 'root') {
      const depths = allowedDepths();
      const index = Math.max(0, depths.indexOf(state.thinkingDepth));
      dom.modeControlMenu.innerHTML = `
        <button type="button" class="current-model" data-section="model">
          <span>${escapeHtml(modelDisplayLabel(state.model))}</span>
          ${depths.length > 1 ? '<small></small>' : ''} ›
        </button>
        ${
          depths.length > 1
            ? `<label class="depth-scale">
          <span>${t('app.depthTitle')}</span>
          <input type="range" min="0" max="${depths.length - 1}" value="${index}"
            aria-valuetext="${escapeAttr(depthLabel(depths[index]))}">
          <i aria-hidden="true">${depths.map(() => '<b></b>').join('')}</i>
        </label>`
            : ''
        }`;
      paintDepth(depths[index]);
      return;
    }

    // Flat list: model or depth
    let items = '';
    if (view === 'model') {
      const models = state.modelList.filter((m) => m.available !== false);
      if (models.length === 0) {
        items = `<div class="composer-menu-label">${escapeHtml(t('app.noModelsHint'))}</div><button type="button" data-action="open-settings">${escapeHtml(t('app.openSettings'))}</button>`;
      } else {
        items = models
          .map(
            (model) =>
              `<button type="button" role="menuitemradio" aria-checked="${model.id === state.model}" data-model="${escapeAttr(model.id)}"><span>${escapeHtml(model.displayName)}</span><span class="menu-check">${model.id === state.model ? '✓' : ''}</span></button>`
          )
          .join('');
      }
    } else {
      items = allowedDepths()
        .map(
          (depth) =>
            `<button type="button" role="menuitemradio" aria-checked="${depth === state.thinkingDepth}" data-depth="${depth}"><span>${depthLabel(depth)}</span><span class="menu-check">${depth === state.thinkingDepth ? '✓' : ''}</span></button>`
        )
        .join('');
    }
    dom.modeControlMenu.innerHTML = items;
  }

  const tones = [
    ['default', t('app.toneDefault'), t('app.toneDefaultHint')],
    ['professional', t('app.toneProfessional'), t('app.toneProfessionalHint')],
    ['friendly', t('app.toneFriendly'), t('app.toneFriendlyHint')],
    ['candid', t('app.toneCandid'), t('app.toneCandidHint')],
    ['imaginative', t('app.toneImaginative'), t('app.toneImaginativeHint')],
    ['efficient', t('app.toneEfficient'), t('app.toneEfficientHint')],
    ['roast', t('app.toneRoast'), t('app.toneRoastHint')],
  ];

  // ─── Settings modal ────────────────────────────────────────────────────
  const settingsIcon = (paths) =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const settingsNavIcons = {
    personalization: settingsIcon(
      '<circle cx="12" cy="8.2" r="3.6"/><path d="M5 19.4c1.3-3 4-4.7 7-4.7s5.7 1.7 7 4.7"/>'
    ),
    memory: settingsIcon('<path d="M7 4.5h10c.6 0 1 .4 1 1V20l-6-3.5L6 20V5.5c0-.6.4-1 1-1z"/>'),
    language: settingsIcon(
      '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.4 2.2 3.7 5 3.7 8s-1.3 5.8-3.7 8c-2.4-2.2-3.7-5-3.7-8S9.6 6.2 12 4z"/>'
    ),
    models: settingsIcon(
      '<rect x="6.2" y="6.2" width="11.6" height="11.6" rx="2"/><rect x="10.2" y="10.2" width="3.6" height="3.6" rx="0.6"/><path d="M9 3.2v3M15 3.2v3M9 17.8v3M15 17.8v3M3.2 9h3M3.2 15h3M17.8 9h3M17.8 15h3"/>'
    ),
    projects: settingsIcon(
      '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
    ),
    usage: settingsIcon('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
    data: settingsIcon(
      '<ellipse cx="12" cy="5.6" rx="7" ry="2.8"/><path d="M5 5.6v12.8c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V5.6"/><path d="M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8"/>'
    ),
  };

  // 联网搜索按需在输入框「+」菜单开启；触发方式与密钥沿用已保存的值，
  // 密钥留空则走服务器 .env 的 TAVILY_API_KEY。
  const WEB_SEARCH_MODES = ['auto', 'always'];
  const DEFAULT_WEB_SEARCH = {
    enabled: false,
    mode: 'auto',
    provider: 'auto',
    clarify: true,
    apiKey: '',
  };

  /** 存储里的值可能来自旧版本或被手改，读回来一律收敛到合法形状。 */
  function normalizeWebSearch(value) {
    const raw = value && typeof value === 'object' ? value : {};
    return {
      enabled: raw.enabled === undefined ? DEFAULT_WEB_SEARCH.enabled : Boolean(raw.enabled),
      provider: ['auto', 'bing', 'tavily'].includes(raw.provider) ? raw.provider : 'auto',
      clarify: raw.clarify !== false,
      mode: WEB_SEARCH_MODES.includes(raw.mode) ? raw.mode : DEFAULT_WEB_SEARCH.mode,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim().slice(0, 512) : '',
    };
  }

  /** 把旧的 localStorage 开关（hlabs_smart_search）迁移成设置项，只做一次。 */
  function migrateLegacyWebSearch(stored) {
    if (stored) return stored;
    let legacy = null;
    try {
      legacy = localStorage.getItem('hlabs_smart_search');
      if (legacy !== null) localStorage.removeItem('hlabs_smart_search');
    } catch {
      legacy = null;
    }
    // `enabled` must be explicit here: it is the user's old opt-in, not the
    // new-profile default (which intentionally starts off).
    return legacy === '1' ? { ...DEFAULT_WEB_SEARCH, enabled: true, mode: 'always' } : null;
  }

  /**
   * Adopt a settings snapshot into live state (boot, and remote sync changes).
   * Extracted from boot so a cross-version settings change can be applied
   * WITHOUT reloading the page: a reload wipes whatever the user was typing,
   * and it used to fire every time the peer client rewrote a settings row.
   */
  function adoptSettings(settings = {}) {
    state.pinnedChats = Array.isArray(settings.pinnedChats)
      ? settings.pinnedChats.filter(
          (item) => typeof item?.id === 'string' && typeof item.title === 'string'
        )
      : [];
    renderPins();
    if (settings.personalization) state.personalization = settings.personalization;
    if (settings.profile) {
      state.profile = settings.profile;
      const heading = dom.messages?.querySelector('.welcome h1');
      if (heading) heading.textContent = greeting();
    }
    if (typeof settings.memoryEnabled === 'boolean') state.memoryEnabled = settings.memoryEnabled;
    if (settings.modelSettings) {
      state.modelSettings = settings.modelSettings;
    }
    if (settings.usageStats && typeof settings.usageStats === 'object') {
      state.usageStats = settings.usageStats;
    }
    if (settings.customPrices && typeof settings.customPrices === 'object') {
      state.customPrices = settings.customPrices;
    }
    // 联网搜索设置：含旧版 localStorage 开关（hlabs_smart_search）的一次性迁移。
    // `undefined` 表示这次快照没带该键（单键刷新），不能把它重置成默认值。
    if (settings.webSearch !== undefined) {
      const migratedWebSearch = migrateLegacyWebSearch(settings.webSearch);
      state.webSearch = normalizeWebSearch(migratedWebSearch);
      if (migratedWebSearch && !settings.webSearch) {
        window.HLabsStorage.setSetting('webSearch', state.webSearch).catch(() => {});
      }
      // Adopted settings (including remote changes synced from another device)
      // must reach the composer switch, or it would show the stale state.
      renderSearchToggle();
    }
    // 工具调用开关：随设备同步（settings 表）。只认布尔值，其他形状回落关闭。
    if (settings.tools !== undefined && settings.tools !== null) {
      state.toolsEnabled = settings.tools?.enabled === true;
      renderToolsToggle();
    }
    // 深度研究档位偏好：只认 quick/deep，armed 永不从存储恢复（一次性状态）。
    if (settings.deepResearch !== undefined && settings.deepResearch !== null) {
      const preset = settings.deepResearch?.preset;
      if (preset === 'quick' || preset === 'deep') {
        if (!state.deepResearch) state.deepResearch = { armed: false, preset: 'deep' };
        state.deepResearch.preset = preset;
      }
    }
  }

  /** Keys adoptSettings() consumes — the remote-change path refetches these. */
  const SHARED_SETTING_KEYS = [
    'personalization',
    'profile',
    'memoryEnabled',
    'modelSettings',
    'webSearch',
    'pinnedChats',
    'deepResearch',
    'tools',
  ];
  const DEFAULT_SHARED_SETTINGS = {
    personalization: { tone: 'default', customInstructions: '' },
    profile: { nickname: '', occupation: '', details: '' },
    memoryEnabled: true,
    modelSettings: { disabledModels: [], customProviders: [] },
    webSearch: null,
    deepResearch: null,
  };

  /** Re-read the shared settings and adopt them in place (no reload, no draft loss). */
  async function refreshSharedSettings() {
    if (!window.HLabsStorage?.getSettings) return;
    const settings = await window.HLabsStorage.getSettings(
      SHARED_SETTING_KEYS,
      DEFAULT_SHARED_SETTINGS
    );
    const previous = JSON.stringify(state.modelSettings);
    adoptSettings(settings);
    if (
      previous !== JSON.stringify(state.modelSettings) ||
      localStorage.getItem('hlabs_model') !== state.model
    ) {
      await loadModels();
      refreshWelcomeSetup();
    }
    updateChipStates();
  }

  /**
   * /api/health 探测：一次请求、多处复用（联网搜索可用性 + 代码模式入口开关）。
   * 失败缓存为 null（调用方按「未知」处理），不重试、不重复打点。
   */
  let healthProbe = null;
  function probeHealth() {
    if (!healthProbe) {
      // fetch 调用放进微任务：环境里没有 fetch 时也只是一次 null 探测，
      // 而不是从 init 同步抛出、把首屏带崩。
      healthProbe = Promise.resolve()
        .then(() => fetch('/api/health', { headers: authHeaders() }))
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null);
    }
    return healthProbe;
  }

  function initSettingsPopover() {
    if (document.getElementById('settings-modal')) return;
    const modal = document.createElement('div');
    modal.id = 'settings-modal';
    modal.className = 'settings-modal';
    modal.innerHTML = `
      <div class="settings-dialog" role="dialog" aria-modal="true" aria-label="${t('app.settings')}">
        <button class="settings-close" type="button" title="${t('app.close')}" aria-label="${t('app.returnApp')}">${settingsIcon('<path d="M20 12H4m7-7-7 7 7 7"/>')}<span>${t('app.returnApp')}</span></button>
        <aside class="settings-nav">
          <div class="settings-search">
            ${settingsIcon('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.4-4.4"/>')}
            <input id="settings-search" type="text" placeholder="${t('app.searchSettings')}" aria-label="${t('app.searchSettings')}" autocomplete="off">
          </div>
          <nav class="settings-nav-list">
            <div class="settings-nav-group">
              <div class="settings-nav-group-label">${t('app.navGroupConversation')}</div>
              <button class="active" data-panel="personalization">${settingsNavIcons.personalization}<span>${window.HLabsUtils.t('app.navPersonalization')}</span></button>
              <button data-panel="internet">${settingsIcon('<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5M4 10h13M10 4a11 11 0 0 1 0 13M11 4a11 11 0 0 0 0 13"/>')}<span>${t('ui.searchToggle')}</span></button>
              <button data-panel="memory">${settingsNavIcons.memory}<span>${window.HLabsUtils.t('app.navMemory')}</span></button>
            </div>
            <div class="settings-nav-group">
              <div class="settings-nav-group-label">${t('app.navGroupAppearance')}</div>
              <button data-panel="language">${settingsNavIcons.language}<span>${t('app.navAppearance')}</span></button>
            </div>
            <div class="settings-nav-group">
              <div class="settings-nav-group-label">${t('app.navGroupModels')}</div>
              <button data-panel="models">${settingsNavIcons.models}<span>${window.HLabsUtils.t('app.navModels')}</span></button>
            </div>
            <div class="settings-nav-group">
              <div class="settings-nav-group-label">${t('app.navGroupKnowledge')}</div>
              <button data-panel="projects">${settingsNavIcons.projects}<span>${t('app.navProjects')}</span></button>
            </div>
            <div class="settings-nav-group">
              <div class="settings-nav-group-label">${t('app.navGroupData')}</div>
              <button data-panel="usage">${settingsNavIcons.usage}<span>${t('app.navUsage')}</span></button>
              <button data-panel="data">${settingsNavIcons.data}<span>${window.HLabsUtils.t('app.navData')}</span></button>
            </div>
          </nav>
          <div id="settings-search-empty" class="settings-search-empty" hidden>${t('app.searchNoResults')}</div>
        </aside>
        <main class="settings-main">
          <button class="settings-mobile-back" type="button">‹ ${t('app.backToSettings')}</button>
          <section class="settings-panel active" data-panel="personalization">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navPersonalization')}</h2><p>${window.HLabsUtils.t('app.persHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><label for="profile-nickname">${window.HLabsUtils.t('app.nickname')}</label></div>
              <input id="profile-nickname" class="setting-inline-input" maxlength="80" placeholder="${t('app.nicknamePlaceholder')}">
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><label for="profile-occupation">${window.HLabsUtils.t('app.occupation')}</label></div>
              <input id="profile-occupation" class="setting-inline-input" maxlength="120" placeholder="${t('app.occupationPlaceholder')}">
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="profile-details">${window.HLabsUtils.t('app.details')}</label></div>
              <textarea id="profile-details" maxlength="2000" placeholder="${t('app.detailsPlaceholder')}"></textarea>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><label for="tone-select">${window.HLabsUtils.t('app.tone')}</label><small id="tone-hint"></small></div>
              <select id="tone-select" class="settings-select">${tones
                .map(([id, name]) => `<option value="${id}">${name}</option>`)
                .join('')}</select>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.tools')}</strong><small>${window.HLabsUtils.t('app.toolsHint')}</small></div>
              <label class="switch"><input id="tools-enabled" type="checkbox" aria-label="${window.HLabsUtils.t('app.tools')}"><span></span></label>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="custom-instructions">${window.HLabsUtils.t('app.customInstructions')}</label></div>
              <textarea id="custom-instructions" maxlength="10000" placeholder="${t('app.customInstructionsPlaceholder')}"></textarea>
              <small id="instructions-count" class="setting-count">0 / 10000</small>
            </div>
            <div class="settings-footer is-sticky"><button id="personalization-reset" class="secondary">${window.HLabsUtils.t('app.resetDefault')}</button><button id="personalization-save" class="primary">${window.HLabsUtils.t('app.save')}</button></div>
          </section>
          <section class="settings-panel ws-settings" data-panel="internet"></section>
          <section class="settings-panel" data-panel="memory">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navMemory')}</h2><p>${window.HLabsUtils.t('app.memHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.memEnable')}</strong><small>${window.HLabsUtils.t('app.memEnableHint')}</small></div>
              <label class="switch"><input id="memory-enabled" type="checkbox" aria-label="${window.HLabsUtils.t('app.memEnable')}"><span></span></label>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.memSaved')}</strong><small>${window.HLabsUtils.t('app.memSavedHint')}</small></div>
              <button id="memory-clear" class="secondary">${window.HLabsUtils.t('app.memClearAll')}</button>
            </div>
            <div id="memory-list" class="memory-list"></div>
          </section>
          <section class="settings-panel" data-panel="language">
            <header class="settings-panel-head"><h2>${t('app.navAppearance')}</h2><p>${t('app.appearanceHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.theme')}</strong><small>${window.HLabsUtils.t('app.themeHint')}</small></div>
              <div class="theme-choice" role="group" aria-label="${window.HLabsUtils.t('app.theme')}">
                <button type="button" class="theme-choice-btn" data-theme-choice="system" aria-pressed="false">${window.HLabsUtils.t('app.themeSystem')}</button>
                <button type="button" class="theme-choice-btn" data-theme-choice="light" aria-pressed="false">${window.HLabsUtils.t('app.themeLight')}</button>
                <button type="button" class="theme-choice-btn" data-theme-choice="dark" aria-pressed="false">${window.HLabsUtils.t('app.themeDark')}</button>
              </div>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${t('app.langTitle')}</strong></div>
              <select id="language-select" class="settings-select" aria-label="${t('app.langTitle')}">
                <option value="zh-CN">${t('app.langZh')}</option>
                <option value="en">${t('app.langEn')}</option>
              </select>
            </div>
          </section>
          <section class="settings-panel" data-panel="models">
            <header class="settings-panel-head models-panel-head">
              <div>
                <h2>${window.HLabsUtils.t('app.navModels')}</h2>
                <p>${window.HLabsUtils.t('app.modelsHint')}</p>
              </div>
              <div class="models-head-actions">
                <button class="icon-btn" id="models-fetch-btn" type="button" title="${t('app.fetchModelsHint')}" aria-label="${t('app.fetchModels')}">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
                </button>
                <button class="primary" data-action="add-provider" type="button">${window.HLabsUtils.t('app.addProvider')}</button>
              </div>
            </header>
            <div class="models-layout">
              <aside class="provider-list" id="provider-list"></aside>
              <div class="provider-detail" id="provider-detail"></div>
            </div>
            <div class="setting-item setting-item-block models-token-row">
              <div class="setting-item-info"><label for="agent-remote-token">${window.HLabsUtils.t('app.remoteToken')}</label><small>${t('app.remoteTokenPlaceholder')}</small></div>
              <input id="agent-remote-token" type="password" autocomplete="off" placeholder="${t('app.remoteTokenPlaceholder')}">
            </div>
          </section>
          <section class="settings-panel" data-panel="projects">
            <header class="settings-panel-head"><h2>${t('app.navProjects')}</h2><p>${t('app.projectsHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><label for="project-name">${t('app.projectName')}</label><small id="project-context-hint"></small></div>
              <input id="project-name" class="setting-inline-input" maxlength="80">
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><label for="project-instructions">${t('app.projectInstructions')}</label></div>
              <textarea id="project-instructions" maxlength="10000" placeholder="${t('app.projectInstructionsPlaceholder')}"></textarea>
              <small id="project-instructions-count" class="setting-count">0 / 10000</small>
            </div>
            <div class="settings-footer">
              <button id="project-delete" class="secondary">${t('app.projectDelete')}</button>
              <button id="project-new" class="secondary">${t('app.projectNew')}</button>
              <button id="project-save" class="primary">${window.HLabsUtils.t('app.save')}</button>
            </div>
          </section>
          <section class="settings-panel" data-panel="usage">
            <header class="settings-panel-head"><h2>${t('app.navUsage')}</h2><p>${t('app.usageHint')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${t('app.usageTotalLabel')}</strong><small id="usage-summary"></small></div>
              <button id="usage-reset" class="secondary">${t('app.usageReset')}</button>
            </div>
            <div class="setting-item setting-item-block">
              <div class="setting-item-info"><strong>${t('app.usagePrices')}</strong><small>${t('app.usagePricesHint')}</small></div>
              <div id="usage-prices" class="usage-prices"></div>
            </div>
            <table id="usage-table" class="usage-table" hidden>
              <thead><tr>
                <th>${t('app.usageModel')}</th><th>${t('app.usageTurns')}</th><th>${t('app.usageInput')}</th><th>${t('app.usageOutput')}</th><th>${t('app.usageCost')}</th>
              </tr></thead>
              <tbody id="usage-tbody"></tbody>
            </table>
          </section>
          <section class="settings-panel" data-panel="data">
            <header class="settings-panel-head"><h2>${window.HLabsUtils.t('app.navData')}</h2><p>${window.HLabsUtils.t('app.aboutText')}</p></header>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.storageUsage')}</strong></div>
              <span id="settings-storage-value" class="setting-item-value">${window.HLabsUtils.t('app.calculating')}</span>
            </div>
            <div class="setting-item" id="settings-persist-row" hidden>
              <div class="setting-item-info"><strong>${t('app.persistTitle')}</strong><small>${t('app.persistHint')}</small></div>
              <button id="settings-persist-request" class="secondary">${t('app.persistAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.exportJson')}</strong><small>${window.HLabsUtils.t('app.jsonBackupNote')}</small></div>
              <button id="settings-export" class="secondary">${t('app.exportAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.importJson')}</strong></div>
              <button id="settings-import" class="secondary">${t('app.importAction')}</button>
            </div>
            <div class="setting-item">
              <div class="setting-item-info"><strong>${window.HLabsUtils.t('app.clearData')}</strong></div>
              <button id="settings-clear" class="secondary danger">${t('app.clearAction')}</button>
            </div>
          </section>
          <input id="settings-import-file" type="file" accept="application/json,.json" hidden />
        </main>
      </div>`;
    document.body.appendChild(modal);
    let lastSettingsViewportMobile = settingsIsMobile();
    window.addEventListener('resize', () => {
      const nowMobile = settingsIsMobile();
      if (nowMobile === lastSettingsViewportMobile) return;
      lastSettingsViewportMobile = nowMobile;
      const open = document.getElementById('settings-modal');
      if (!open?.classList.contains('open') || open.classList.contains('setup-mode')) return;
      if (nowMobile) {
        open.classList.remove('settings-mobile-list');
        // Keep the panel the user was reading instead of throwing them back
        // to the category list after a resize/rotation.
        if (open.querySelector('.settings-panel.active')) {
          open.classList.add('settings-mobile-panel');
        }
      } else {
        open.classList.remove('settings-mobile-list', 'settings-mobile-panel');
      }
    });
    modal.querySelector('.settings-close').addEventListener('click', closeSettingsModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeSettingsModal();
    });
    modal._onEscape = (e) => {
      if (e.key !== 'Escape' || !modal.classList.contains('open')) return;
      closeSettingsModal();
    };
    document.addEventListener('keydown', modal._onEscape);
    modal.querySelectorAll('.settings-nav-list button').forEach((button) =>
      button.addEventListener('click', () => {
        activateSettingsPanel(modal, button.dataset.panel, { fromNavigation: true });
      })
    );
    modal.querySelector('.settings-mobile-back')?.addEventListener('click', () => {
      modal.classList.remove('settings-mobile-panel');
      modal.classList.add('settings-mobile-list');
      modal.querySelector('.settings-nav-list button.active')?.focus();
    });
    // 侧栏搜索：按导航标题过滤，全部隐藏时显示空态提示。
    const searchInput = modal.querySelector('#settings-search');
    const navButtons = [...modal.querySelectorAll('.settings-nav-list button')];
    const searchEmpty = modal.querySelector('#settings-search-empty');
    searchInput.addEventListener('input', () => {
      const query = searchInput.value.trim().toLowerCase();
      let visible = 0;
      navButtons.forEach((button) => {
        const hit = !query || button.textContent.toLowerCase().includes(query);
        button.hidden = !hit;
        if (hit) visible += 1;
      });
      modal.querySelectorAll('.settings-nav-group').forEach((group) => {
        group.hidden = !Array.from(group.querySelectorAll('button')).some(
          (button) => !button.hidden
        );
      });
      searchEmpty.hidden = visible > 0;
    });
    const toneSelect = modal.querySelector('#tone-select');
    const toneHint = modal.querySelector('#tone-hint');
    const syncToneHint = () => {
      const tone = tones.find(([id]) => id === toneSelect.value) || tones[0];
      toneHint.textContent = tone[2];
    };
    toneSelect.addEventListener('change', syncToneHint);
    const langSelect = modal.querySelector('#language-select');
    langSelect.value = window.HLabsUtils.languagePreference();
    langSelect.addEventListener('change', () => {
      window.HLabsUtils.setLanguagePreference(langSelect.value);
      showToast(t('app.langSwitched'));
      setTimeout(() => location.reload(), 700);
    });
    const remoteTokenInput = modal.querySelector('#agent-remote-token');
    remoteTokenInput.value = localStorage.getItem('hlabs_agent_remote_token') || '';
    remoteTokenInput.addEventListener('input', () => {
      localStorage.setItem('hlabs_agent_remote_token', remoteTokenInput.value.trim());
    });
    const instructions = modal.querySelector('#custom-instructions');
    const counter = modal.querySelector('#instructions-count');
    instructions.addEventListener('input', () => {
      counter.textContent = `${instructions.value.length} / 10000`;
    });
    // Project panel: edits whichever folder is active in the sidebar. Creating
    // one is a single click that lands the caret in the name field.
    const projectInstructions = modal.querySelector('#project-instructions');
    projectInstructions.addEventListener('input', () => {
      modal.querySelector('#project-instructions-count').textContent =
        `${projectInstructions.value.length} / 10000`;
    });
    modal
      .querySelector('#project-save')
      .addEventListener('click', () => void saveProjectFromPanel());
    modal.querySelector('#project-new').addEventListener('click', () => void createProject());
    modal
      .querySelector('#project-delete')
      .addEventListener('click', () => void deleteActiveProject());
    // Delegated: the rows are re-rendered on every change.
    modal.querySelector('#usage-prices').addEventListener('change', (event) => {
      const input = event.target.closest('input[data-price]');
      const row = event.target.closest('.usage-price-row');
      if (!input || !row) return;
      setCustomPrice(row.dataset.model, input.dataset.price, input.value);
    });
    modal.querySelector('#usage-reset').addEventListener('click', () => {
      if (!usageTotals().turns) return;
      if (!window.confirm(t('app.usageResetConfirm'))) return;
      resetUsageStats();
      showToast(t('app.usageResetDone'));
    });
    modal.querySelector('#personalization-save').addEventListener('click', async () => {
      state.personalization = {
        tone: toneSelect.value || 'default',
        customInstructions: instructions.value.trim(),
      };
      state.profile = {
        nickname: modal.querySelector('#profile-nickname').value.trim(),
        occupation: modal.querySelector('#profile-occupation').value.trim(),
        details: modal.querySelector('#profile-details').value.trim(),
      };
      await Promise.all([
        window.HLabsStorage.setSetting('personalization', state.personalization),
        window.HLabsStorage.setSetting('profile', state.profile),
      ]);
      refreshWelcomeSetup();
      showToast(t('app.persSaved'));
    });
    // 主题三态：写 localStorage（hlabs_theme）并立即生效；首帧落地与系统偏好
    // 跟随都在 theme-boot.js，这里只搬 DOM 状态。设备同步走不到它——主题是这
    // 台机器的显示偏好，不该跟着账号漂移（settings 表不参与）。
    const toolsBox = modal.querySelector('#tools-enabled');
    if (toolsBox) {
      toolsBox.checked = state.toolsEnabled === true;
      toolsBox.addEventListener('change', () => {
        void toggleToolsEnabled();
      });
    }
    modal.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyThemePreference(btn.dataset.themeChoice);
        syncThemeForm();
        showToast(t('app.themeSaved'));
      });
    });
    modal.querySelector('#personalization-reset').addEventListener('click', async () => {
      state.personalization = { tone: 'default', customInstructions: '' };
      state.profile = { nickname: '', occupation: '', details: '' };
      await Promise.all([
        window.HLabsStorage.setSetting('personalization', state.personalization),
        window.HLabsStorage.setSetting('profile', state.profile),
      ]);
      refreshWelcomeSetup();
      syncPersonalizationForm();
      showToast(t('app.defaultRestored'));
    });
    modal.querySelector('#memory-enabled').addEventListener('change', async (event) => {
      state.memoryEnabled = event.target.checked;
      await window.HLabsStorage.setSetting('memoryEnabled', state.memoryEnabled);
    });
    modal.querySelector('#memory-clear').addEventListener('click', async () => {
      if (!state.memories.length || !confirm(t('app.confirmClearMem'))) return;
      await Promise.all(
        state.memories.map((memory) => window.HLabsStorage.deleteMemory(memory.id))
      );
      state.memories = [];
      renderMemories();
    });
    const persistRequest = modal.querySelector('#settings-persist-request');
    if (persistRequest) {
      persistRequest.addEventListener('click', async () => {
        const granted = await window.HLabsStorage.requestPersistentStorage();
        state.persistentStorage = granted;
        refreshStorageEstimate();
        if (granted) showToast(t('app.persistGranted'));
      });
    }
    modal.querySelector('#settings-export').addEventListener('click', async () => {
      const payload = await window.HLabsStorage.exportAll();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = trackObjectUrl(URL.createObjectURL(blob));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `hlabs-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      releaseObjectUrl(url);
      showToast(t('app.dataExported'));
    });
    const importFile = modal.querySelector('#settings-import-file');
    modal.querySelector('#settings-import').addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', async () => {
      const file = importFile.files?.[0];
      if (!file) return;
      try {
        const payload = JSON.parse(await file.text());
        const preview = await window.HLabsStorage.importAll(payload, { dryRun: true });
        const conflicts = Number(preview?.conflicts || 0);
        if (conflicts > 0) {
          const ok = confirm(`${window.HLabsUtils.t('app.confirmImport', { conflicts })}`);
          if (!ok) {
            showToast(t('app.importCancelled'));
            return;
          }
        }
        const result = await window.HLabsStorage.importAll(payload, {
          allowOverwrite: conflicts > 0,
        });
        const note = result?.conflicts
          ? t('app.importOverwriteNote', { conflicts: result.conflicts })
          : '';
        showToast(`${window.HLabsUtils.t('app.importDone', { note })}`);
        setTimeout(() => location.reload(), 500);
      } catch (error) {
        showToast(t('app.importFailedPrefix') + error.message);
      } finally {
        importFile.value = '';
      }
    });
    modal.querySelector('#settings-clear').addEventListener('click', async () => {
      if (!confirm(t('app.confirmClearAll'))) return;
      await window.HLabsStorage.clearAll();
      showToast(t('app.dataCleared'));
      setTimeout(() => location.assign('/'), 300);
    });
  }

  function syncPersonalizationForm() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    const toneSelect = modal.querySelector('#tone-select');
    toneSelect.value = state.personalization.tone || 'default';
    const tone = tones.find(([id]) => id === toneSelect.value) || tones[0];
    modal.querySelector('#tone-hint').textContent = tone[2];
    const textarea = modal.querySelector('#custom-instructions');
    textarea.value = state.personalization.customInstructions || '';
    modal.querySelector('#instructions-count').textContent = `${textarea.value.length} / 10000`;
    modal.querySelector('#profile-nickname').value = state.profile.nickname || '';
    modal.querySelector('#profile-occupation').value = state.profile.occupation || '';
    modal.querySelector('#profile-details').value = state.profile.details || '';
    modal.querySelector('#memory-enabled').checked = state.memoryEnabled;
    syncThemeForm();
    renderToolsToggle();
  }

  /** 工具调用开关：设置面板与水合共用同一个渲染入口。 */
  function renderToolsToggle() {
    const box = document.getElementById('settings-modal')?.querySelector('#tools-enabled');
    if (box) box.checked = state.toolsEnabled === true;
  }

  /** 打开/关闭工具调用；与联网开关同一条持久化通道（settings 表随设备同步）。 */
  async function toggleToolsEnabled() {
    state.toolsEnabled = !state.toolsEnabled;
    renderToolsToggle();
    try {
      await window.HLabsStorage.setSetting('tools', { enabled: state.toolsEnabled });
    } catch {
      // 持久化失败不阻断本次会话：开关仍对后续消息生效。
    }
  }

  /** 读回当前主题偏好（system|light|dark），非法值一律回落 system。 */
  function themePreference() {
    try {
      const v = (localStorage.getItem('hlabs_theme') || 'system').trim();
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch {
      return 'system';
    }
  }

  function applyThemePreference(pref) {
    const p = pref === 'light' || pref === 'dark' ? pref : 'system';
    // theme-boot.js（head，早于样式表）负责落 data-theme 与跟随系统；
    // 这里争取同一条写入路径，避免两处定义"偏好长什么样"。
    if (window.HLabsTheme && typeof window.HLabsTheme.set === 'function') {
      window.HLabsTheme.set(p);
      return;
    }
    try {
      localStorage.setItem('hlabs_theme', p);
    } catch {
      /* storage unavailable — 下次启动生效 */
    }
  }

  function syncThemeForm() {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    const pref = themePreference();
    modal.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.themeChoice === pref));
    });
  }

  function initThemeChoice() {
    // 系统在 system 档切换深浅色时，按钮态要跟着亮（theme-boot 已重画页面）。
    if (window.HLabsTheme && typeof window.HLabsTheme.subscribe === 'function') {
      window.HLabsTheme.subscribe(() => syncThemeForm());
    }
    syncThemeForm();
  }

  // 模态焦点管理：打开聚焦首个可交互控件，Tab 圈闭，关闭归还焦点。
  let lastFocusedBeforeModal = null;

  /** Focusable descendants that are actually visible — hidden inputs must not
   *  count as the last stop, or Tab walks straight out of the modal. */
  function visibleFocusables(root) {
    return Array.from(
      root.querySelectorAll(
        'button, [href], input, select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'
      )
    ).filter(
      (el) =>
        !el.disabled &&
        !el.closest('[hidden]') &&
        el.getAttribute('aria-hidden') !== 'true' &&
        el.offsetParent !== null
    );
  }

  function trapFocus(event, modal) {
    if (event.key !== 'Tab') return;
    const focusables = visibleFocusables(modal);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /** Containers beside the modal: unreachable while it is open. */
  const MODAL_BACKGROUND_SELECTORS = ['#sidebar', '#sidebar-scrim', '#main-area'];

  function setModalBackgroundInert(modal, inert) {
    for (const selector of MODAL_BACKGROUND_SELECTORS) {
      const el = document.querySelector(selector);
      if (!el || el === modal || el.contains(modal)) continue;
      if (inert) {
        el.setAttribute('inert', '');
        el.setAttribute('aria-hidden', 'true');
      } else {
        el.removeAttribute('inert');
        el.removeAttribute('aria-hidden');
      }
    }
  }

  function settingsIsMobile() {
    return window.matchMedia('(max-width: 768px)').matches;
  }

  function activateSettingsPanel(modal, panel, { fromNavigation = false } = {}) {
    if (!panel || panel === 'setup') return;
    modal.querySelector('.settings-main').scrollTop = 0;
    modal
      .querySelectorAll('.settings-nav-list button')
      .forEach((button) => button.classList.toggle('active', button.dataset.panel === panel));
    modal
      .querySelectorAll('.settings-panel')
      .forEach((section) => section.classList.toggle('active', section.dataset.panel === panel));
    if (settingsIsMobile()) {
      modal.classList.remove('settings-mobile-list');
      modal.classList.add('settings-mobile-panel');
    }
    if (panel === 'internet')
      window.HLabsWebResearch.settings(modal.querySelector('.ws-settings'), {
        state,
        probeHealth,
        authHeaders,
        paint: renderSearchToggle,
        setDepth: setResearchPreset,
      });
    if (panel === 'memory') renderMemories();
    if (panel === 'models') renderModelSettings();
    if (panel === 'projects') renderProjectPanel();
    if (panel === 'usage') renderUsagePanel();
    if (panel === 'data') refreshStorageEstimate();
    if (fromNavigation && settingsIsMobile()) {
      modal.querySelector('.settings-mobile-back')?.focus();
    }
  }

  function openSettingsModal(panel) {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    // Idempotent: re-opening (e.g. the #settings hash fires again) must not
    // overwrite _onTrapKey, which would leak the previous keydown listener and
    // make close() unable to remove it.
    if (modal.classList.contains('open')) return;
    const explicitPanel = typeof panel === 'string' && panel.length > 0;
    const mobile = settingsIsMobile();
    const target = explicitPanel ? panel : mobile ? null : 'personalization';
    lastFocusedBeforeModal = document.activeElement;
    modal.classList.remove('setup-mode', 'settings-mobile-list', 'settings-mobile-panel');
    modal.querySelector('.setup-flow')?.remove();
    modal.classList.add('open');
    setModalBackgroundInert(modal, true);
    syncPersonalizationForm();
    if (target === 'setup') {
      modal.classList.add('setup-mode');
      modal
        .querySelectorAll('.settings-panel')
        .forEach((section) => section.classList.remove('active'));
      modal
        .querySelectorAll('.settings-nav-list button')
        .forEach((button) => button.classList.remove('active'));
    } else if (target) {
      activateSettingsPanel(modal, target);
    } else {
      // Mobile defaults to a full-screen category list, then drills into one
      // panel with a back action instead of a horizontally scrolling tab row.
      modal.classList.add('settings-mobile-list');
    }
    // ARIA 模态应有焦点（首个可交互控件），并把 keydown 圈闭挂到模态上。
    const firstField =
      target === 'setup'
        ? modal.querySelector('.setup-flow input, .setup-flow button')
        : modal.classList.contains('settings-mobile-list')
          ? modal.querySelector('#settings-search')
          : modal.classList.contains('settings-mobile-panel')
            ? modal.querySelector('.settings-mobile-back')
            : modal.querySelector(
                '.settings-panel.active input, .settings-panel.active select, .settings-panel.active textarea, .settings-panel.active button'
              ) || modal.querySelector('.settings-close');
    if (firstField) firstField.focus();
    modal._onTrapKey = (event) => trapFocus(event, modal);
    modal.addEventListener('keydown', modal._onTrapKey);
  }

  // Code opens this same settings document. Keep the original Harness history entry
  // (workspace, session and query) intact and never accept a redirect URL from the hash.
  const codePanel = /^#code-(settings|models|personalization|memory)$/.exec(location.hash)?.[1];
  function closeSettingsModal() {
    const modal = document.getElementById('settings-modal');
    if (modal?.classList.contains('open')) {
      if (codePanel) {
        if (history.length > 1 && document.referrer.startsWith(location.origin + '/harness')) {
          history.back();
        } else {
          location.replace('/harness/');
        }
        return;
      }
      modal.classList.remove('open', 'setup-mode', 'settings-mobile-list', 'settings-mobile-panel');
      modal.querySelector('.setup-flow')?.remove();
      setModalBackgroundInert(modal, false);
      if (modal._onTrapKey) modal.removeEventListener('keydown', modal._onTrapKey);
      if (
        lastFocusedBeforeModal &&
        typeof lastFocusedBeforeModal.focus === 'function' &&
        document.contains(lastFocusedBeforeModal)
      ) {
        lastFocusedBeforeModal.focus();
      }
      lastFocusedBeforeModal = null;
    }
  }

  async function refreshStorageEstimate() {
    const element = document.getElementById('settings-storage-value');
    if (!element) return;
    // Only warn when the browser explicitly refused persistence (null = the API
    // is unavailable, which is not actionable for the user).
    const persistRow = document.getElementById('settings-persist-row');
    if (persistRow) persistRow.hidden = state.persistentStorage !== false;
    try {
      const estimate = await window.HLabsStorage.storageEstimate();
      element.textContent = estimate.quota
        ? `${readableBytes(estimate.usage)} / ${readableBytes(estimate.quota)}`
        : readableBytes(estimate.usage);
    } catch {
      element.textContent = t('app.unavailable');
    }
  }

  function renderMemories() {
    const list = document.getElementById('memory-list');
    if (!list) return;
    list.innerHTML = '';
    if (!state.memories.length) {
      list.innerHTML = '<div class="memory-empty">' + t('app.memEmpty') + '</div>';
      return;
    }
    state.memories.forEach((memory) => {
      const row = document.createElement('div');
      row.className = 'memory-row';
      const text = document.createElement('span');
      text.textContent = memory.content;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = t('app.delete');
      remove.addEventListener('click', async () => {
        await window.HLabsStorage.deleteMemory(memory.id);
        state.memories = state.memories.filter((item) => item.id !== memory.id);
        renderMemories();
      });
      row.append(text, remove);
      list.appendChild(row);
    });
  }

  async function rememberFromUserMessage(text, conversationId) {
    const value = String(text || '').trim();
    if (!state.memoryEnabled || !value || value.length > 2_000) return;
    try {
      const response = await fetch('/api/memory/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          message: value,
          existingMemories: state.memories
            .slice(0, 50)
            .map((memory) => String(memory?.content ?? '').slice(0, 500)),
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      });
      if (!response.ok) {
        // 静默吞掉 400 时，记忆判定坏掉与「本次不值得记」无法区分。
        console.warn('memory decide failed', response.status);
        return;
      }
      const decision = await response.json();
      if (!state.memoryEnabled) return;
      if (decision.shouldRemember !== true || typeof decision.memory !== 'string') return;
      const saved = await window.HLabsStorage.saveMemory(decision.memory, conversationId);
      if (!saved) return;
      state.memories = await window.HLabsStorage.listMemories();
      showToast(t('app.memRemembered'));
      renderMemories();
    } catch {
      // Memory is optional and must never interrupt the chat flow.
    }
  }

  function effectivePersonalization(project, knowledgeBase) {
    const context = [];
    if (state.profile.nickname) context.push(`用户${t('app.nickname')}：${state.profile.nickname}`);
    if (state.profile.occupation)
      context.push(`用户${t('app.occupation')}：${state.profile.occupation}`);
    if (state.profile.details) context.push(`用户详情：${state.profile.details}`);
    if (state.memoryEnabled && state.memories.length) {
      context.push(
        '已保存记忆：\n' +
          state.memories
            .slice(0, 30)
            .map((memory) => `- ${memory.content}`)
            .join('\n')
      );
    }
    const knowledgeInstruction = knowledgeBase
      ? `当前对话绑定了知识库「${knowledgeBase.name}」。回答时优先依据本轮提供的知识库检索片段，引用时说明来自哪份文档；如果没有检索到相关片段，请明确说明知识库中没有足够依据，不要编造。`
      : '';
    const custom = [
      state.personalization.customInstructions,
      context.join('\n'),
      knowledgeInstruction,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 10_000);
    // The folder's standing prompt travels as its own field so the server can
    // place it between the tone and the user's custom instructions, and so the
    // two are capped independently.
    const projectInstructions = projectRules.instructionsFor
      ? projectRules.instructionsFor(project)
      : '';
    return {
      tone: state.personalization.tone,
      customInstructions: custom || undefined,
      ...(projectInstructions ? { projectInstructions } : {}),
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  //  SEND (the main function)
  // ═══════════════════════════════════════════════════════════════════
  function imageDataUrl(image) {
    const value = image?.base64 || '';
    if (value.startsWith('data:')) return value;
    return `data:${image?.mimeType || 'image/jpeg'};base64,${value}`;
  }

  function serializeMessagesForApi(messages, currentUser) {
    // 服务端 MAX_MESSAGES=100 直接 400：只发尾部窗口，本地历史保持完整。
    return apiMessageWindow(messages, MAX_API_MESSAGES).map((message) => {
      if (message !== currentUser && message.video) {
        return {
          role: message.role,
          content: `[${t('app.videoMessage')}] ${message.content || ''}`,
        };
      }
      if (message !== currentUser && message.images?.length) {
        const description = message.imageDescription || '[历史图片已上传，但没有可用的图片描述]';
        return {
          role: message.role,
          content: `${description}\n\n${message.content || '(图片消息)'}`,
        };
      }
      if (message.imageDescription && message !== currentUser) {
        return {
          role: message.role,
          content: `${message.imageDescription}\n\n${message.content || ''}`,
        };
      }
      if (
        message === currentUser &&
        message.imageDescription &&
        !message.images?.some((image) => Boolean(image.base64))
      ) {
        return {
          role: message.role,
          content: `${message.imageDescription}\n\n${message.content || ''}`,
        };
      }
      return { role: message.role, content: message.content };
    });
  }

  // The gate itself lives in the tested helper (public/js/hlabs-utils.js) so the
  // "is this reasoning worth showing" rule has coverage; it decides whether a
  // turn's thought block is rendered at all, not just what gets persisted.
  const isLeakedSearchMetaThought = (text) => window.HLabsUtils.isLeakedSearchMetaThought(text);

  const {
    completedProcessLabel,
    createProcessTimelineElement,
    setProcessTimelineLabel,
    appendProcessStep,
    fillProcessTextContent,
    addProcessThought,
    updateProcessAnalysis,
    addProcessOutline,
    updateProcessSearch,
  } = window.HLabsProcessTimeline.create({ openSearchResultsDrawer });

  const choices = window.HLabsChatChoices.create({
    state,
    dom,
    getConv,
    uid,
    messageForNode: messageListUi.messageForNode,
    adoptModel(model) {
      updateSendBtn();
      if (state.model === model.id) return;
      const current = state.modelList.find((item) => item.id === model.id);
      if (!current || current.baseUrl !== model.baseUrl) return;
      state.model = model.id;
      localStorage.setItem('hlabs_model', model.id);
      updateModelDependentUI();
      void window.HLabsStorage.setSetting('modelSettings', state.modelSettings).catch(() =>
        showToast(t('app.saveFailed'))
      );
    },
    addConversation(saved, open) {
      state.conversations = [saved, ...state.conversations.filter((c) => c.id !== saved.id)];
      invalidateConvIndex();
      if (open) switchConv(saved.id);
      else renderHistory();
    },
    showToast,
    openSettings: openSettingsModal,
    serialize: serializeMessagesForApi,
    authHeaders,
    recordUsage,
    readComposerText,
    maxChars: MAX_COMPOSER_CHARS,
  });
  messageListUi.init({
    decorate: choices.decorate,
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
  });
  const renderMessages = (...args) => {
    messageListUi.renderMessages(...args);
    chatKbUi?.sync();
  };
  const renderNewUserMessage = (...args) => messageListUi.renderNewUserMessage(...args);

  /** Ask the server for up to three clarifying questions. [] on any failure. */
  async function fetchClarifyQuestions(question, conv, signal) {
    try {
      const recent = (conv.messages || [])
        .slice(-8)
        .map(
          (m) =>
            `${m.role === 'user' ? '用户' : '助手'}：${String(
              typeof m.content === 'string' ? m.content : ''
            ).slice(0, 400)}`
        )
        .join('\n');
      const res = await fetch('/api/research/clarify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        signal,
        body: JSON.stringify({
          question,
          conversationContext: recent.slice(0, 4000),
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      });
      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data?.questions)) return [];
      return data.questions
        .map((q) => String(q || '').trim())
        .filter(Boolean)
        .slice(0, 3);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      console.warn('clarify request failed', err);
      return [];
    }
  }

  /** Compact「研究简报」block: what was asked, what the user added, which preset. */
  function buildClarifySummaryElement(record) {
    const record_ = record || {};
    const questions = Array.isArray(record_.questions) ? record_.questions : [];
    const answers = Array.isArray(record_.answers) ? record_.answers : [];
    const presetLabel = t(
      record_.preset === 'quick' ? 'app.researchDepthQuick' : 'app.researchDepthDeep'
    );
    const box = document.createElement('details');
    box.className = 'research-brief';
    box.open = true;
    const rows = questions
      .map((q, i) => {
        const answer = String(answers[i] || '').trim();
        return (
          `<div class="research-brief-row">` +
          `<span class="research-brief-q">${escapeHtml(q)}</span>` +
          `<span class="research-brief-a">${escapeHtml(
            answer || window.HLabsUtils.t('app.researchBriefUnanswered')
          )}</span>` +
          `</div>`
        );
      })
      .join('');
    box.innerHTML =
      `<summary>` +
      `<span class="research-brief-title">${escapeHtml(t('app.researchBrief'))}</span>` +
      `<span class="research-brief-preset">${escapeHtml(presetLabel)}</span>` +
      `<span class="research-brief-toggle">▼</span>` +
      `</summary>` +
      `<div class="research-brief-body">${rows}</div>`;
    return box;
  }

  /**
   * Render the clarify card inside the assistant shell and wait for the user.
   * Resolves `{ skipped, answers, preset }` (answers aligned with questions,
   * '' where left blank) or `null` when the turn was aborted while waiting.
   */
  function showClarifyCardAwait(asstDiv, questions, signal) {
    return new Promise((resolve) => {
      const contentDiv = asstDiv.querySelector('.message-content');
      if (!contentDiv) {
        resolve(null);
        return;
      }
      contentDiv.innerHTML = '';
      let preset = state.deepResearch?.preset === 'quick' ? 'quick' : 'deep';

      const card = document.createElement('div');
      card.className = 'research-clarify-card';
      const questionHtml = questions
        .map(
          (q, i) =>
            `<label class="research-clarify-q">` +
            `<span class="research-clarify-q-text">${i + 1}. ${escapeHtml(q)}</span>` +
            `<textarea rows="2" data-clarify-index="${i}" placeholder="${escapeAttr(
              window.HLabsUtils.t('app.researchClarifyPlaceholder')
            )}"></textarea>` +
            `</label>`
        )
        .join('');
      card.innerHTML =
        `<div class="research-clarify-head">` +
        `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/><path d="M8 11h6M11 8v6"/></svg>` +
        `<span class="research-clarify-title">${escapeHtml(t('app.researchClarifyTitle'))}</span>` +
        `</div>` +
        `<div class="research-clarify-hint">${escapeHtml(t('app.researchClarifyHint'))}</div>` +
        `<div class="research-clarify-questions">${questionHtml}</div>` +
        `<div class="research-clarify-depth">` +
        `<span class="research-clarify-depth-label">${escapeHtml(t('app.researchDepthLabel'))}</span>` +
        `<div class="research-depth-seg" role="radiogroup">` +
        `<button type="button" data-preset="quick">${escapeHtml(t('app.researchDepthQuick'))}</button>` +
        `<button type="button" data-preset="deep" class="is-on">${escapeHtml(t('app.researchDepthDeep'))}</button>` +
        `</div></div>` +
        `<div class="research-clarify-actions">` +
        `<button type="button" class="research-skip-btn">${escapeHtml(t('app.researchSkip'))}</button>` +
        `<button type="button" class="research-start-btn">${escapeHtml(t('app.researchStart'))}</button>` +
        `</div>`;
      contentDiv.appendChild(card);
      scrollBottom();

      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      function onAbort() {
        settle(null);
      }
      function settle(value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }

      card.querySelectorAll('.research-depth-seg button').forEach((btn) => {
        btn.classList.toggle('is-on', btn.dataset.preset === preset);
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(btn.dataset.preset === preset));
        btn.addEventListener('click', () => {
          preset = btn.dataset.preset === 'quick' ? 'quick' : 'deep';
          card.querySelectorAll('.research-depth-seg button').forEach((b) => {
            b.classList.toggle('is-on', b === btn);
            b.setAttribute('aria-checked', String(b === btn));
          });
        });
      });

      const collect = () => {
        const answers = questions.map(() => '');
        card.querySelectorAll('textarea[data-clarify-index]').forEach((ta) => {
          const idx = Number(ta.dataset.clarifyIndex);
          if (Number.isInteger(idx) && idx >= 0 && idx < answers.length) {
            answers[idx] = String(ta.value || '')
              .trim()
              .slice(0, 2000);
          }
        });
        return answers;
      };

      card.querySelector('.research-start-btn')?.addEventListener('click', () => {
        setResearchPreset(preset);
        settle({ skipped: false, answers: collect(), preset });
      });
      card.querySelector('.research-skip-btn')?.addEventListener('click', () => {
        setResearchPreset(preset);
        settle({ skipped: true, answers: questions.map(() => ''), preset });
      });
      signal?.addEventListener('abort', onAbort);
    });
  }

  /** Collapse the clarify card into the persisted brief + a fresh typing row. */
  function renderClarifySummary(asstDiv, record) {
    const contentDiv = asstDiv.querySelector('.message-content');
    if (!contentDiv) return;
    contentDiv.innerHTML = '';
    contentDiv.appendChild(buildClarifySummaryElement(record));
    contentDiv.insertAdjacentHTML(
      'beforeend',
      '<div class="typing-indicator"><span class="typing-text">' +
        escapeHtml(window.HLabsUtils.t('app.thinking')) +
        '</span><span></span><span></span><span></span></div>'
    );
    scrollBottom();
  }

  /**
   * 服务端 4xx 正文里的原因（`{ error: "..." }`，见 doSend 的 res.text 分支）。
   * HTTP 400 有两种形态：SSRF 闸门返回的是可操作的中文句子（"baseUrl 指向不允许的
   * 地址（api.stepfun.com）"——默认 fake-IP 段 198.18/15 已自动放行；代理若改用别的
   * 保留地址段，仍要把该主机加进 HLABS_TRUSTED_PROVIDER_HOSTS），请求体校验返回的
   * 是英文句子。前者原样透出，后者对读中文界面的用户没有意义。
   */
  function serverErrorDetail(err) {
    const message = (err && err.message) || String(err || '');
    const match = /^HTTP \d{3}: (.+)$/.exec(message.trim());
    return match ? match[1].trim() : '';
  }

  function friendlyError(err) {
    if (!err) return t('app.requestFailed');
    const msg = (err.message || String(err)).toLowerCase();
    if (
      msg.includes('failed to fetch') ||
      msg.includes('fetch failed') ||
      msg.includes('networkerror') ||
      msg.includes('network error')
    ) {
      return t('app.networkFailed');
    }
    if (msg.includes('abort') || msg.includes('aborted')) {
      return t('app.requestCancelled');
    }
    // The server's 400s are English validation sentences ("messages must be a
    // non-empty array of valid messages") — meaningless to a user reading a
    // Chinese UI, so they map to one localized hint. The exception is the
    // outbound gate's own message, which is Chinese and actionable: it names the
    // host and the reason, so it is shown verbatim instead of the generic hint.
    if (msg.includes('400') || msg.includes('bad request')) {
      const detail = serverErrorDetail(err);
      if (detail && /[\u4e00-\u9fff]/.test(detail)) return detail;
      return t('util.requestRejected');
    }
    // 图片超限（413）正是这句提示说的那件事。
    if (msg.includes('413') || msg.includes('too large') || msg.includes('payload too large')) {
      return t('util.requestRejected');
    }
    if (msg.includes('401') || msg.includes('unauthorized')) {
      return t('app.apiKeyInvalid');
    }
    if (msg.includes('402') || msg.includes('payment required')) {
      return t('app.apiQuota');
    }
    if (msg.includes('429') || msg.includes('rate limit')) {
      return t('app.tooFrequent');
    }
    if (msg.includes('500') || msg.includes('internal server error')) {
      return t('app.serverError');
    }
    return err.message || t('app.requestFailedConfig');
  }
  window.__friendlyError = friendlyError;

  /** Retrieve top excerpts from the conversation's selected local folder for this turn. */
  async function retrieveKnowledgeBaseForTurn(kb, query, signal) {
    const response = await fetch('/api/kb/retrieve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ path: kb.path, query: String(query || '').slice(0, 8_000), topK: 5 }),
      signal,
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      const detail = (data && data.error) || `HTTP ${response.status}`;
      throw new Error(t('app.chatKbRetrieveFailed', { detail }));
    }
    if (!data || !Number.isFinite(data.files) || data.files <= 0) {
      throw new Error(t('app.chatKbEmpty'));
    }
    if (!Array.isArray(data.selected)) return [];
    return data.selected
      .filter(
        (block) =>
          block &&
          typeof block.content === 'string' &&
          block.content.length > 0 &&
          block.content.length <= 60_000
      )
      .slice(0, 8)
      .map((block) => ({
        ...(typeof block.source === 'string' ? { source: block.source.slice(0, 240) } : {}),
        ...(Number.isFinite(block.ord) ? { ord: block.ord } : {}),
        ...(Number.isFinite(block.score) ? { score: block.score } : {}),
        content: block.content,
      }));
  }

  async function doSend(text, options = {}) {
    if (!options.force) {
      if (state.isStreaming) {
        return;
      }
    }

    if (!getModel()) {
      showToast(t('app.configModelFirst'));
      return;
    }

    const reuseLastUser = options.reuseLastUser === true;
    let userText = text || readComposerText(dom.inputContent);
    if (userText.length > MAX_COMPOSER_CHARS) {
      showToast(
        `${window.HLabsUtils.t('app.msgTooLong', { max: MAX_COMPOSER_CHARS, len: userText.length })}`
      );
      return;
    }
    if (
      !reuseLastUser &&
      !userText &&
      !state.attachments.length &&
      !state.textAttachments.some((item) => !item.parsing)
    )
      return;

    // Snapshot the composer's pending attachments BEFORE any navigation. The
    // route handler clears them (it must, for a real route change), and on the
    // welcome page the send navigates first — so reading `state.attachments`
    // afterwards found an empty list and dropped what the user had staged,
    // images and files alike, without saying so.
    const pendingImages = reuseLastUser ? [] : state.attachments.filter((a) => !isVideo(a));
    const pendingVideo = reuseLastUser ? undefined : state.attachments.find(isVideo);
    if (!mediaAllowed(pendingImages, pendingVideo)) return;
    // 发送键已把「解析中」的条目排除在外，这里再滤一道：真发出去的附件必须有内容。
    const pendingTextAttachments = reuseLastUser
      ? []
      : state.textAttachments.filter((item) => !item.parsing);
    // 提前发送时仍在解析的文档附件不随消息走，也不被清除（见 clearComposerAttachments）：
    // 解析完成后它们留在输入卡上，用户可随下一条消息发送。
    const stillParsing = state.textAttachments.filter((item) => item.parsing);
    if (stillParsing.length) {
      showToast(
        window.HLabsUtils.t('app.docStillParsing', {
          names: stillParsing.map((item) => item.name).join('、'),
        })
      );
    }

    // If in welcome mode, create first conversation and navigate
    let conv;
    if (state.mode === 'welcome') {
      const pendingKnowledgeBase = knowledgeBaseDraft;
      knowledgeBaseDraft = null;
      conv = newConv();
      if (pendingKnowledgeBase) {
        conv.knowledgeBase = pendingKnowledgeBase;
        markDirty(conv);
      }
      navigateTo('/c/' + conv.id);
    } else {
      conv = ensureConv();
    }

    if (!conv) return;
    // 旧版本持久化的会话可能缺 messages 数组（读路径已规范化，这里兜底防御）
    if (!Array.isArray(conv.messages)) conv.messages = [];

    let userMsg;
    /** This turn's user message index, recorded before the request goes out. */
    let userAnchorIndex = -1;
    if (reuseLastUser) {
      const idx = lastUserIdx(conv.messages);
      if (idx < 0) return;
      userMsg = conv.messages[idx];
      if (!mediaAllowed(userMsg.images, userMsg.video)) return;
      userAnchorIndex = idx;
      userText = isEmptyImageOnlyContent(userMsg.content) ? '' : userMsg.content;
    } else {
      userMsg = {
        role: 'user',
        // An image-only turn carries its content in `images`; storing a
        // placeholder here put a Chinese string in the user's conversation
        // and showed it in an English UI. Empty is valid (`isMessageContent`
        // accepts it) and the UI renders a localised label instead.
        content: userText || '',
        video: pendingVideo,
        images: pendingImages.length
          ? pendingImages.map((a) => ({ base64: a.base64, name: a.name, mimeType: a.mimeType }))
          : undefined,
        attachments: pendingTextAttachments.length
          ? pendingTextAttachments.map((item) => ({ ...item }))
          : undefined,
      };
      conv.messages.push(userMsg);
      userAnchorIndex = conv.messages.length - 1;
      markDirty(conv);
      void rememberFromUserMessage(userText, conv.id);
    }

    if (!reuseLastUser && conv.title === t('app.newChat')) {
      conv.title = '…';
      markDirty(conv);
      persist();
      renderHistory();
      // Model-generated title, using the active model's own provider
      const titleController = new AbortController();
      const titleTimer = setTimeout(() => titleController.abort(), 20_000);
      fetch('/api/title', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        signal: titleController.signal,
        body: JSON.stringify({
          message: userText || '',
          model: getModel() || undefined,
          ...getModelProviderConfig(getModel()),
        }),
      })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((d) => {
          // 期间会话可能已被删除/切换：仅当目标会话仍存在时才落标题
          if (!state.conversations.some((c) => c.id === conv.id)) return;
          if (d.title && d.title.length > 1) conv.title = d.title;
          else conv.title = generateTitle(userText || t('app.imageMessage'));
          markDirty(conv);
          persist();
          renderHistory();
        })
        .catch((err) => {
          if (err.name === 'AbortError') return;
          if (!state.conversations.some((c) => c.id === conv.id)) return;
          conv.title = generateTitle(userText || t('app.imageMessage'));
          markDirty(conv);
          persist();
          renderHistory();
        })
        .finally(() => clearTimeout(titleTimer));
    } else {
      persist();
      renderHistory();
    }
    if (reuseLastUser) renderMessages();
    else renderNewUserMessage(conv, userMsg);

    dom.inputContent.textContent = '';
    // Same helper the navigation paths use, so there is one definition of
    // "attachments are consumed".
    clearComposerAttachments();
    scrollBottom();

    // Create assistant message shell with typing indicator (single element, no remove+add jump)
    const asstDiv = document.createElement('div');
    asstDiv.className = 'message message-assistant';
    asstDiv.innerHTML = `
      <div class="message-avatar"><img src="/assets/logo.png" alt="HLabs" width="28" height="28" /></div>
      <div class="message-body">
        <div class="message-content markdown-body">
	          <div class="typing-indicator"><span class="typing-text">${window.HLabsUtils.t('app.thinking')}</span><span></span><span></span><span></span></div>
	        </div>
		        <div class="message-actions" style="display:none">
          <button class="action-btn copy-btn" title="${t('app.copy')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
          <button class="action-btn md-btn" title="${t('app.copyMarkdown')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M4 5h16v14H4z"/><path d="M8 9v6M8 15l-2-2M8 15l2-2M13 9v6M13 15l3-3v3"/>
            </svg>
          </button>
          <button class="action-btn retry-btn" title="${t('app.retry')}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
          </button>
        </div>
      </div>
    `;
    dom.messages.appendChild(asstDiv);
    scrollBottom();

    const selectedModel = getModel();
    const selectedDepth = normalizeDepthForModel(selectedModel, state.thinkingDepth);
    const singleRunId = uid();
    const singleStartedAt = Date.now();

    let fullContent = '';
    let searchSources = null;
    let thinkingContent = '';
    /** Live element holding the streamed thought text (replaced on rebuild). */
    let thinkingTextEl = null;
    // 思考是逐 token 到达的，泄漏判定因此是增量的：一旦命中就锁死，避免后续
    // token 又把同一段被判定泄漏的思考重新累积、重新渲染出来。
    let thinkingLeaked = false;
    // Throttled thought writer: its target is read at write time, so rebuilding
    // the thought surface mid-stream can never strand the accumulated text in a
    // detached node (see HLabsUtils.createThrottledTextWriter).
    const thinkingWriter = createThrottledTextWriter({
      target: () => thinkingTextEl,
    });
    let visionFullDesc = '';
    let streamFailed = false;
    let streamCompleted = false;
    /**
     * The `error` event's message, when one arrived.
     *
     * The failure is normally printed into the bubble by that handler. This is
     * the fallback for the case where the bubble has no visible text at all
     * (the turn produced nothing before dying): an empty assistant turn plus
     * 「模型没有返回任何内容」 hides the one actionable sentence the server
     * sent, which is exactly what a misconfigured provider (e.g. an API Format
     * the chat path cannot use) needs to say.
     */
    let streamErrorText = '';
    /** Upstream hit its output cap — the visible answer is clipped. */
    let answerTruncated = false;
    // Token usage reported by the upstream for this turn, if any.
    let answerUsage = null;
    /** Context window the server budgeted this turn against (0 = unknown). */
    let answerContextWindow = 0;
    /** Web search was requested but the provider was unreachable this turn. */
    let searchDegraded = false;
    const searchLog = { engine: '', round: 0, queries: [], count: 0 };
    let streamRenderer = null;
    let searchResultCount = 0;
    let searchAnalysisText = '';
    let searchPlanThought = '';
    /** Deep-research metadata replayed by the timeline on reload. */
    let researchOutline = [];
    let researchRounds = 0;
    /**
     * Deep-research request params ({depth, clarifications}) once the clarify
     * phase resolves, and the clarify record persisted on the assistant
     * message. Declared at function scope: `persistAssistantTurn` below runs
     * on failure paths and must see them even when the turn died mid-clarify.
     */
    let researchParams = null;
    let clarifyRecord = null;

    /**
     * Persist the assistant turn exactly once, from any terminal path
     * (success, server `error` event, transport drop, manual stop).
     *
     * Before this helper the error paths returned/threw *before* the assistant
     * message was pushed, so the partial text the user was looking at was never
     * written to IndexedDB — reopening the conversation showed an error with the
     * answer gone. The manual-stop path already persisted; this makes the other
     * paths match it.
     *
     * Idempotent on purpose: the `error` event and the catch block can both fire
     * for the same turn, and two copies of one answer would be worse than none.
     */
    let assistantPersisted = false;
    function persistAssistantTurn(status, content) {
      if (assistantPersisted) return false;
      assistantPersisted = true;
      const msg = Object.assign(
        {
          id: uid(),
          role: 'assistant',
          content,
          modelId: selectedModel,
          runId: singleRunId,
          status,
          durationMs: Date.now() - singleStartedAt,
        },
        // Rules for which turn metadata survives a reload live in the tested
        // helper (public/js/hlabs-utils.js) rather than inline here.
        window.HLabsUtils.assistantMessageFields(
          {
            searchSources,
            searchResultCount,
            searchAnalysis: searchAnalysisText,
            searchPlanThought,
            thinkingContent,
            visionDescription: visionFullDesc,
            truncated: answerTruncated,
            usage: answerUsage,
            contextWindow: answerContextWindow,
            searchDegraded,
            searchLog,
            researchOutline,
            researchRounds,
            researchClarify: clarifyRecord,
          },
          isLeakedSearchMetaThought
        )
      );
      if (visionFullDesc) userMsg.imageDescription = visionFullDesc;
      // Inserted after this turn's own user message, not appended: Stop flips
      // `isStreaming` false before the aborted fetch settles, so the next
      // question can already be in the array by the time this runs — appending
      // put the old answer after the new question.
      conv.messages.splice(assistantInsertIndex(conv.messages, userMsg, userAnchorIndex), 0, msg);
      messageListUi.associateNode(asstDiv, msg);
      markDirty(conv);
      persist();
      return true;
    }

    state.isStreaming = true;
    // A peer client changed settings while the previous turn was streaming:
    // adopt them now, before this turn captures its provider configuration.
    if (pendingSharedSettingsRefresh) {
      pendingSharedSettingsRefresh = false;
      void refreshSharedSettings().catch(() => {});
    }
    const streamController = new AbortController();
    state.abortController = streamController;
    let streamAborted = false;
    updateSendBtn();
    setStreamingMode(true);

    // Everything below runs inside try/finally so streaming state (send
    // button, mode capsule) is always restored, even on setup failures.
    try {
      // Knowledge-base turn: retrieve relevant excerpts BEFORE calling the
      // model, then pass them through the existing `retrieved` Chat field. The
      // model, provider and streaming UI stay exactly the same.
      const activeKnowledgeBase = knowledgeBaseForConversation(conv);
      let kbRetrieved = [];
      if (activeKnowledgeBase) {
        const typingText = asstDiv.querySelector('.typing-text');
        if (typingText) {
          typingText.textContent = t('app.chatKbRetrieving', { name: activeKnowledgeBase.name });
        }
        kbRetrieved = await retrieveKnowledgeBaseForTurn(
          activeKnowledgeBase,
          userText || '',
          streamController.signal
        );
        if (typingText) typingText.textContent = t('app.thinking');
      }

      // ── Deep research: clarification phase ──
      // Armed from the + menu; one-shot (cleared the moment it is consumed).
      // The clarify card takes over the assistant shell that held the typing
      // indicator, and the report streams into the same bubble below the
      // collapsed 研究简报 — one assistant message, like ChatGPT's flow.
      if (state.deepResearch?.armed) {
        state.deepResearch.armed = false;
        renderResearchToggle();
        const clarifyQuestions =
          state.webSearch.clarify === false
            ? []
            : await fetchClarifyQuestions(userText, conv, streamController.signal);
        if (streamController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        researchParams = { depth: state.deepResearch.preset || 'deep', clarifications: [] };
        if (clarifyQuestions.length > 0) {
          const resolved = await showClarifyCardAwait(
            asstDiv,
            clarifyQuestions,
            streamController.signal
          );
          if (!resolved) throw new DOMException('Aborted', 'AbortError');
          const depth = resolved.preset || state.deepResearch.preset || 'deep';
          researchParams = {
            depth,
            // Only answered pairs travel to the server; blank answers stay local
            // for the brief's display.
            clarifications: resolved.skipped
              ? []
              : clarifyQuestions
                  .map((q, i) => ({ question: q, answer: resolved.answers[i] || '' }))
                  .filter((pair) => pair.answer),
          };
          clarifyRecord = {
            questions: clarifyQuestions,
            answers: resolved.answers,
            skipped: resolved.skipped === true,
            preset: depth,
          };
          renderClarifySummary(asstDiv, clarifyRecord);
        }
      }

      // No model meta row — process timeline header carries duration (reference UI)
      // A run-log write must not kill the turn: storage trouble here used to
      // surface as "请求失败" before any request was even made.
      try {
        await window.HLabsStorage.saveRun({
          id: singleRunId,
          conversationId: conv.id,
          modelId: selectedModel,
          status: 'generating',
          startedAt: singleStartedAt,
          createdAt: singleStartedAt,
        });
      } catch (runErr) {
        console.error('saveRun (generating) failed', runErr);
      }
      const msgsForAPI = serializeMessagesForApi(conv.messages, userMsg, selectedModel);
      // Support multiple images — strip data-URL prefix for API
      const imageList = (userMsg.images || [])
        .filter((img) => typeof img.base64 === 'string' && img.base64.length > 0)
        .map((img) => {
          const b64 = img.base64 || '';
          return {
            data: b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64,
            mimeType: img.mimeType || (b64.match(/^data:([^;]+);/) || [])[1] || 'image/jpeg',
          };
        });

      const requestBody = {
        messages: msgsForAPI,
        images: imageList.length ? imageList : undefined,
        video: userMsg.video?.base64
          ? {
              mimeType: userMsg.video.mimeType,
              data: userMsg.video.base64.split(',').at(-1),
            }
          : undefined,
        thinkingDepth: selectedDepth,
        model: selectedModel,
        personalization: effectivePersonalization(
          projectForConversation(conv),
          activeKnowledgeBase
        ),
        attachments: userMsg.attachments,
        retrieved: kbRetrieved.length ? kbRetrieved : undefined,
        // 联网搜索：开关与触发方式来自设置面板；密钥可留空（服务器 .env 兜底）。
        // 关闭时不带密钥，避免无用凭据出现在不会检索的请求里。
        searchEnabled: Boolean(state.webSearch.enabled) || Boolean(researchParams),
        forceSearch: Boolean(
          state.webSearch.enabled && state.webSearch.mode === 'always' && !researchParams
        ),
        searchProvider:
          state.webSearch.enabled || researchParams ? state.webSearch.provider : undefined,
        searchApiKey:
          (state.webSearch.enabled || researchParams) && state.webSearch.provider !== 'bing'
            ? state.webSearch.apiKey || undefined
            : undefined,
        // 深度研究：+ 菜单武装后的一次性请求；服务端要求联网可用。
        deepResearch: researchParams ? true : undefined,
        researchDepth: researchParams?.depth,
        clarifications:
          researchParams && researchParams.clarifications.length
            ? researchParams.clarifications
            : undefined,
        // 工具调用：关着就不带这个键（旧服务端/旧行为零影响）；开着才请服务端
        // advertised 内置工具并跑工具循环。maxToolRounds 由服务端夹上限。
        toolSettings: state.toolsEnabled ? { toolsEnabled: true } : undefined,
        // 让服务端按该模型的上下文窗口裁剪提示词；缺省时服务端自查 models.dev 目录。
        contextWindow: contextWindowFor(selectedModel) || undefined,
        // 该模型能否直接读图。能则由服务端把图片原样交给它（原生多模态），
        // 否则才回退到"先用视觉模型描述、再把描述当文本注入"。
        //
        // 此前前端从不发送这个字段，服务端 `body.supportsVision === true` 恒为
        // false，于是把模型标成"输入类型：图片"也永远走降级路径：多花一次模型
        // 调用、多一段延迟，还要承担描述损失。
        supportsVision:
          state.modelList.find((m) => m.id === selectedModel)?.inputTypes?.includes('image') ===
          true,
        ...getModelProviderConfig(selectedModel),
      };

      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(requestBody),
        signal: streamController.signal,
      });

      if (!res.ok) {
        // Read the body: the server answers 4xx/5xx with `{ error: "..." }`
        // carrying the actual reason (invalid provider config, upstream rejected
        // the model, …). Discarding it left the user with a bare "HTTP 400".
        let detail = '';
        try {
          const raw = await res.text();
          try {
            const parsed = JSON.parse(raw);
            detail = String(parsed?.error || parsed?.message || '').trim();
          } catch {
            detail = raw.trim().slice(0, 300);
          }
        } catch {
          // Body already consumed/unreadable — fall back to the status alone.
        }
        throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
      }

      // Transition: remove typing indicator, insert three stable sub-containers
      const contentDiv = asstDiv.querySelector('.message-content');
      const typingIndicator = contentDiv.querySelector('.typing-indicator');
      if (typingIndicator) typingIndicator.remove();

      // Unified process timeline + independent response container prevent layout jumping
      const runningLabel = researchParams ? t('app.researchRunning') : t('app.thinkingNow');
      const processTimeline = createProcessTimelineElement(runningLabel);
      processTimeline.classList.add('is-running');
      const processDiv = processTimeline.querySelector('.process-timeline-body');
      const responseDiv = document.createElement('div');
      contentDiv.appendChild(responseDiv);
      streamRenderer = createThrottledMarkdownRenderer(() => responseDiv);

      function ensureProcessTimeline() {
        if (!processTimeline.isConnected) contentDiv.insertBefore(processTimeline, responseDiv);
      }

      function stage(phase, payload = {}) {
        ensureProcessTimeline();
        if (payload.engine) searchLog.engine = payload.engine;
        if (Number.isInteger(payload.round)) searchLog.round = payload.round + 1;
        if (Array.isArray(payload.queries)) {
          searchLog.round ||= 1;
          searchLog.queries = [...new Set([...searchLog.queries, ...payload.queries])].slice(0, 50);
        }
        searchLog.count = searchResultCount;
        window.HLabsWebResearch.progress(processDiv, phase, searchLog);
      }
      let currentEvent = '';
      let searchBar = null; // search process indicator element
      let thinkingEl = null; // reasoning step inside the timeline

      function setSearchBar(html) {
        ensureProcessTimeline();
        if (!searchBar) {
          searchBar = document.createElement('div');
          searchBar.className = 'process-bar process-step process-status';
          processDiv.appendChild(searchBar);
        } else if (!processDiv.contains(searchBar)) {
          processDiv.appendChild(searchBar);
        }
        searchBar.innerHTML = html;
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error(t('app.noReadableStream'));
      const decoder = new TextDecoder();
      let buf = '';

      function flushLines(lines) {
        for (const ln of lines) {
          const s = ln.trim();
          if (s.startsWith('event: ')) {
            currentEvent = s.slice(7).trim();
          } else if (s.startsWith('data:')) {
            try {
              const d = JSON.parse(s.slice(5).trimStart());
              switch (currentEvent) {
                case 'image_description': {
                  // Store and show image description inline
                  if (d.full) {
                    visionFullDesc = d.full;
                    ensureProcessTimeline();
                    const desc = document.createElement('div');
                    desc.className = 'process-step process-vision';
                    desc.textContent = d.full.length > 150 ? d.full.slice(0, 150) + '…' : d.full;
                    appendProcessStep(processDiv, desc);
                    scrollBottom();
                  } else if (d.error) {
                    ensureProcessTimeline();
                    const info = document.createElement('div');
                    info.className = 'process-step process-error';
                    info.textContent = t('app.imgAnalysisFailed');
                    appendProcessStep(processDiv, info);
                    scrollBottom();
                  }
                  break;
                }
                case 'search_planning': {
                  stage('planning', d);
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_thought': {
                  const token = String(d.token || '');
                  const text = String(d.text || '').trim();
                  if (token) {
                    searchPlanThought += token;
                  } else if (text && !/规划步骤异常|推理失败|fetch failed/i.test(text)) {
                    if (d.phase === 'refine') {
                      if (!searchPlanThought.includes(text)) {
                        searchPlanThought = searchPlanThought
                          ? `${searchPlanThought}\n\n${text}`
                          : text;
                      }
                    } else {
                      searchPlanThought = text;
                    }
                  } else {
                    break;
                  }
                  if (/规划步骤异常|推理失败|fetch failed/i.test(searchPlanThought)) break;
                  ensureProcessTimeline();
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (!thinkingEl) thinkingEl = addProcessThought(processDiv, '');
                  const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                  let textEl = inner.querySelector(':scope > .process-step-text');
                  if (!textEl || inner.querySelector('ul')) {
                    inner.innerHTML = '<div class="process-step-text"></div>';
                    textEl = inner.querySelector('.process-step-text');
                  }
                  textEl.textContent = searchPlanThought;
                  if (
                    !processDiv.querySelector('.ws-progress') &&
                    processDiv.firstChild !== thinkingEl
                  ) {
                    processDiv.insertBefore(thinkingEl, processDiv.firstChild);
                  }
                  scrollBottom();
                  break;
                }
                case 'search_plan': {
                  stage('search', d);
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_progress': {
                  if (d.degraded || d.failedQueries) searchDegraded = true;
                  if (d.totalQueries) stage('search', d);
                  if (d.totalResults) {
                    ensureProcessTimeline();
                    searchResultCount = Math.max(searchResultCount, Number(d.totalResults) || 0);
                    stage('read', d);
                    if (d.results && d.results.length) {
                      searchSources = d.results.map((r, i) => ({
                        url: r.url,
                        title: r.title,
                        content: r.content || '',
                        publishedDate: r.publishedDate,
                        index: i + 1,
                      }));
                      updateProcessSearch(processDiv, searchSources, searchResultCount);
                    }
                    if (searchBar) {
                      searchBar.remove();
                      searchBar = null;
                    }
                  } else if (d.error) {
                    setSearchBar(
                      `<span class="process-dot is-error"></span><span>${escapeHtml(d.error)}</span>`
                    );
                  }
                  scrollBottom();
                  break;
                }
                case 'tool_call': {
                  // 时间线由搜索类事件懒插入；工具可能先于任何搜索事件到达，
                  // 不 ensure 的话 appendProcessStep 会写进一个游离节点。
                  ensureProcessTimeline();
                  // 工具调用对用户可见：一个静默执行工具的回合与一个凭空编造
                  // 的回合在时间线上无法区分。名称与查询词都转义后渲染。
                  const query = String(d.arguments || '');
                  let label = d.name || 'tool';
                  try {
                    const parsed = JSON.parse(query);
                    if (parsed && typeof parsed === 'object' && typeof parsed.query === 'string') {
                      label = `${d.name} · ${parsed.query}`;
                    }
                  } catch {
                    /* 参数不是 JSON（非法调用）时只显示工具名 */
                  }
                  const step = document.createElement('div');
                  step.className = 'process-step process-tool';
                  step.innerHTML =
                    '<div class="process-step-inner"><span class="process-dot"></span>' +
                    `<span class="process-step-text">${escapeHtml(t('app.toolCall', { name: label }))}</span></div>`;
                  appendProcessStep(processDiv, step);
                  scrollBottom();
                  break;
                }
                case 'tool_result': {
                  ensureProcessTimeline();
                  // 结果只汇报成败与简短预览：工具输出本身是不可信数据，进上下文
                  // 前已由服务端包边界，UI 不做二次渲染（也不该原样展示网页内容）。
                  const ok = d.ok !== false;
                  const step = document.createElement('div');
                  step.className = 'process-step process-tool';
                  step.innerHTML =
                    '<div class="process-step-inner">' +
                    `<span class="process-dot${ok ? '' : ' is-error'}"></span>` +
                    `<span class="process-step-text">${escapeHtml(
                      t(ok ? 'app.toolDone' : 'app.toolFailed')
                    )}</span></div>`;
                  appendProcessStep(processDiv, step);
                  scrollBottom();
                  break;
                }
                case 'search_reading': {
                  stage('read', d);
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  break;
                }
                case 'search_analysis': {
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                    updateProcessSearch(
                      processDiv,
                      searchSources,
                      searchResultCount || searchSources.length
                    );
                    streamRenderer.setSources?.(searchSources);
                  }
                  if (d.token) {
                    searchAnalysisText += d.token;
                    updateProcessAnalysis(processDiv, searchAnalysisText);
                  } else if (d.analysis) {
                    searchAnalysisText = d.analysis;
                    updateProcessAnalysis(processDiv, searchAnalysisText);
                  }
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'search_evaluating': {
                  stage('assess', d);
                  break;
                }
                case 'search_organizing': {
                  stage('write', d);
                  searchResultCount = Number(d.totalResults) || searchResultCount;
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                    streamRenderer.setSources?.(searchSources);
                  }
                  if (searchResultCount > 0 || (searchSources && searchSources.length)) {
                    updateProcessSearch(processDiv, searchSources || [], searchResultCount);
                  }
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  scrollBottom();
                  break;
                }
                case 'research_outline': {
                  stage('write');
                  // Deep research only: the outline the report will follow,
                  // shown as its own timeline step while synthesis starts.
                  if (Array.isArray(d.outline) && d.outline.length) {
                    researchOutline = d.outline.map((item) => String(item));
                    ensureProcessTimeline();
                    addProcessOutline(processDiv, researchOutline);
                  }
                  scrollBottom();
                  break;
                }
                case 'thinking': {
                  // Search-process narrative only; never show final-model rumination
                  // (especially leaked system-prompt / "do I have search?" text).
                  if (searchResultCount > 0 || searchSources?.length || searchPlanThought) break;
                  if (selectedDepth === 'none') break;
                  // 服务端重跑本轮前会先撤回上一次尝试的思考（空回答重试）。不清理的话
                  // 时间线里会连着两轮的思考，却只对应一个回答。
                  if (d.reset) {
                    thinkingContent = '';
                    thinkingLeaked = false;
                    if (thinkingTextEl) thinkingTextEl.textContent = '';
                    thinkingWriter.flush('');
                  }
                  if (thinkingLeaked) break;
                  if (!d.token) break;
                  thinkingContent += d.token;
                  // 思考逐 token 到达后，泄漏判定必须连已渲染的部分一起撤掉：命中时
                  // 只 break 会把前面几个 token 的半截文字留在时间线上，而那正是这段
                  // 判断（模型自述"无法联网搜索"）不允许出现的内容。
                  if (isLeakedSearchMetaThought(thinkingContent)) {
                    thinkingLeaked = true;
                    thinkingContent = '';
                    if (thinkingTextEl) thinkingTextEl.textContent = '';
                    thinkingWriter.flush('');
                    break;
                  }
                  ensureProcessTimeline();
                  setProcessTimelineLabel(processTimeline, runningLabel);
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  if (!thinkingEl) thinkingEl = addProcessThought(processDiv, '');
                  const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                  let textEl = inner.querySelector(':scope > .process-step-text');
                  if (!textEl || inner.querySelector('ul')) {
                    inner.innerHTML = '<div class="process-step-text"></div>';
                    textEl = inner.querySelector('.process-step-text');
                  }
                  // 每 token 刷新会强制布局，故按帧节流；writer 在写入时重新解析
                  // 目标元素，重建后的新 textEl 不会再被旧帧漏写（见 utils 注释）。
                  thinkingTextEl = textEl;
                  thinkingWriter.render(thinkingContent);
                  scrollBottom();
                  break;
                }
                case 'delta': {
                  fullContent += d.token || '';
                  // Throttle rendering: at most one update per animation frame
                  // Remember truncation on the stored message too, so reloading the
                  // conversation does not silently present a clipped answer as complete.
                  if (!streamCompleted && !streamFailed) {
                    streamRenderer.update(fullContent, { sources: searchSources });
                    scrollBottom();
                  }
                  break;
                }
                case 'done': {
                  // The server always follows an `error` event with a `done`
                  // (src/routes/chat.ts), so reaching here does not mean the turn
                  // succeeded: a failed one must not be announced as complete,
                  // must not set `streamCompleted` (that is what marks the run
                  // row 'completed'), and must not have its timeline labelled
                  // 「思考完成」and folded away.
                  const failed = streamFailed;
                  if (!failed) streamCompleted = true;
                  // The server's own final text wins over what we accumulated
                  // from deltas: server-side post-processing (reasoning fallback,
                  // trimming) exists only there, and this is the value that gets
                  // flushed to the bubble, copied, and persisted.
                  if (
                    typeof d.fullResponse === 'string' &&
                    d.fullResponse &&
                    d.fullResponse !== fullContent
                  ) {
                    fullContent = d.fullResponse;
                  }
                  // The upstream stopped at its output cap: the answer is
                  // complete-looking but clipped. Surface it instead of letting
                  // the user assume the model simply finished.
                  if (d.truncated === true) answerTruncated = true;
                  // Sanitized, not stored raw: the value goes into IndexedDB and
                  // is read back by the renderer on every reload.
                  answerUsage = window.HLabsUtils.sanitizeUsage(d.usage);
                  // The window the server actually budgeted against. Preferred
                  // over our own configured value: if the server had to fall
                  // back, its number is the one the trim used.
                  if (Number.isFinite(d.contextWindow) && d.contextWindow > 0) {
                    answerContextWindow = Number(d.contextWindow);
                  }
                  if (d.searchDegraded === true) searchDegraded = true;

                  if (searchDegraded) window.HLabsWebResearch.warning(contentDiv, responseDiv);
                  if (d.toolDegraded) {
                    // 开了工具调用却整轮没用上：原因必须出现在这一轮的时间线里，
                    // 否则用户只会看到"工具好像没生效"。
                    ensureProcessTimeline();
                    const note = document.createElement('div');
                    note.className = 'process-step process-tool';
                    note.innerHTML =
                      '<div class="process-step-inner"><span class="process-dot is-error"></span>' +
                      `<span class="process-step-text">${escapeHtml(String(d.toolDegraded))}</span></div>`;
                    appendProcessStep(processDiv, note);
                  }
                  if (d.keySources && d.keySources.length) {
                    searchSources = d.keySources.map((source, index) => ({
                      title: source.title,
                      url: source.url,
                      content: source.content || source.snippet || '',
                      publishedDate: source.publishedDate,
                      index: index + 1,
                    }));
                  }
                  if (typeof d.searchResultCount === 'number' && d.searchResultCount > 0) {
                    searchResultCount = d.searchResultCount;
                  }
                  if (searchLog.engine || searchLog.queries.length) stage('done');
                  if (d.searchAnalysis) searchAnalysisText = d.searchAnalysis;
                  if (d.searchPlanThought) searchPlanThought = d.searchPlanThought;
                  // Deep-research metadata: the outline (already shown live by
                  // the research_outline handler — keep them in sync) and the
                  // rounds actually executed, both persisted for reload replay.
                  if (Array.isArray(d.researchOutline) && d.researchOutline.length) {
                    researchOutline = d.researchOutline.map((item) => String(item));
                    ensureProcessTimeline();
                    addProcessOutline(processDiv, researchOutline);
                  }
                  if (Number.isFinite(d.researchRounds) && d.researchRounds > 0) {
                    researchRounds = Number(d.researchRounds);
                  }
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }

                  // Rebuild search narrative only
                  if (searchPlanThought && thinkingEl) {
                    const inner = thinkingEl.querySelector('.process-step-inner') || thinkingEl;
                    fillProcessTextContent(inner, searchPlanThought);
                    if (processDiv.firstChild !== thinkingEl) {
                      processDiv.insertBefore(thinkingEl, processDiv.firstChild);
                    }
                  }
                  if (searchSources?.length || searchResultCount) {
                    ensureProcessTimeline();
                    updateProcessSearch(
                      processDiv,
                      searchSources || [],
                      searchResultCount || searchSources?.length || 0
                    );
                  }
                  if (searchAnalysisText) updateProcessAnalysis(processDiv, searchAnalysisText);

                  streamRenderer.flush(fullContent, { sources: searchSources });
                  if (!failed) announce(t('ui.responseComplete'));
                  const responseEl = responseDiv;
                  // A completed stream with no visible text — e.g. new clients
                  // paired with a server whose empty-answer recovery is absent,
                  // or an upstream that emitted only reasoning — must never be
                  // shown as a silent blank reply. When the turn also failed,
                  // quote the server's own sentence: 「没有返回内容」 alone
                  // names no cause and no fix.
                  if (!fullContent.trim()) {
                    const emptyNote = document.createElement('div');
                    emptyNote.className = 'response-empty-note';
                    emptyNote.style.color = 'var(--danger)';
                    emptyNote.textContent = streamErrorText
                      ? `${t('app.emptyResponse')} — ${streamErrorText}`
                      : t('app.emptyResponse');
                    responseDiv.appendChild(emptyNote);
                  }
                  bindCitationClicks(responseEl, searchSources);
                  if (
                    searchSources?.length &&
                    responseEl &&
                    !responseEl.querySelector('.view-search-results-btn')
                  ) {
                    const viewBtn = document.createElement('button');
                    viewBtn.type = 'button';
                    viewBtn.className = 'view-search-results-btn';
                    viewBtn.textContent = t('app.viewResults');
                    viewBtn.addEventListener('click', () => openSearchResultsDrawer(searchSources));
                    responseEl.appendChild(viewBtn);
                  }

                  if (
                    answerTruncated &&
                    responseEl &&
                    !responseEl.querySelector('.truncated-note')
                  ) {
                    const truncNote = document.createElement('div');
                    truncNote.className = 'truncated-note';
                    truncNote.style.cssText =
                      'margin-top:8px;font-size:12px;color:var(--text-muted)';
                    truncNote.textContent = t('app.answerTruncated');
                    responseEl.appendChild(truncNote);
                  }
                  if (processTimeline.isConnected) {
                    // 收尾 flush：最后一个 token 到达后往往已没有下一帧，
                    // 不补写就会停在倒数第二次渲染上（表现为"思考只流了一部分"）。
                    thinkingWriter.flush(thinkingContent);
                    processTimeline.classList.remove('is-running');
                    // The failed case keeps the label the `error` handler set:
                    // 「思考完成」on a turn that died is a claim the turn did not earn.
                    if (!failed) {
                      const hasSearchUi = Boolean(
                        searchResultCount || searchSources?.length || searchPlanThought
                      );
                      const researchMeta =
                        researchRounds > 0 || researchOutline.length
                          ? {
                              rounds: researchRounds,
                              sources: searchSources?.length || searchResultCount || 0,
                            }
                          : null;
                      setProcessTimelineLabel(
                        processTimeline,
                        completedProcessLabel(
                          hasSearchUi || Boolean(thinkingContent),
                          hasSearchUi,
                          Date.now() - singleStartedAt,
                          researchMeta
                        )
                      );
                      processTimeline.open = !fullContent.trim() || answerTruncated;
                    }
                  }
                  if (!failed && fullContent.trim() && !answerTruncated) {
                    const brief = contentDiv.querySelector('.research-brief');
                    if (brief) brief.open = false;
                  }
                  appendUsageNote(
                    responseEl,
                    answerUsage,
                    selectedModel,
                    answerContextWindow || contextWindowFor(selectedModel)
                  );
                  const doneActions = asstDiv.querySelector('.message-actions');
                  if (doneActions) doneActions.style.display = '';
                  scrollBottom();
                  break;
                }
                case 'error': {
                  streamFailed = true;
                  // Render what we actually received before tearing down the
                  // throttled painter. `cancel()` only stops the pending frame —
                  // it does not repaint — so a bubble mid-token would keep the
                  // caret and an unclosed fence. flush() cancels and paints the
                  // final markdown in one step.
                  streamRenderer.flush(fullContent, { sources: searchSources });
                  if (searchBar) {
                    searchBar.remove();
                    searchBar = null;
                  }
                  if (processTimeline.isConnected) {
                    // 中断也要把已收到的思考落盘，避免停在半截。
                    thinkingWriter.flush(thinkingContent);
                    processTimeline.classList.remove('is-running');
                    setProcessTimelineLabel(
                      processTimeline,
                      completedProcessLabel(
                        Boolean(thinkingContent),
                        searchResultCount > 0 || Boolean(searchSources?.length),
                        Date.now() - singleStartedAt
                      ) || t('app.processIncomplete')
                    );
                  }
                  const raw = String(d.message || t('app.unknownError'));
                  const friendly =
                    /fetch failed|network|ECONNREFUSED|ENOTFOUND|Failed to fetch/i.test(raw)
                      ? t('app.modelConnFailed')
                      : raw;
                  streamErrorText = friendly;
                  const err = document.createElement('div');
                  err.style.color = 'var(--danger)';
                  err.textContent = friendly;
                  responseDiv.appendChild(err);
                  // Keep whatever the model already produced. The stream is dead
                  // but the partial answer is real content the user can still
                  // read and copy; only the error line above marks the failure.
                  if (fullContent || thinkingContent) {
                    persistAssistantTurn('failed', fullContent || t('app.stoppedContent'));
                  }
                  break;
                }
              }
            } catch {
              /* skip bad JSON */
            }
            currentEvent = '';
          }
        }
      }

      // Idle watchdog: `reader.read()` never settles on a half-open connection
      // (sleep/wake, VPN drop, proxy timeout), which left `state.isStreaming`
      // true forever — the send button stuck showing "stop" with no way out but
      // a reload. The server emits a heartbeat comment every 15s, so silence
      // past this threshold means the link is dead, not that the model is busy.
      const STREAM_IDLE_TIMEOUT_MS = 90_000;
      let idleTimer = null;
      const disarmIdleWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
      };
      const armIdleWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (streamCompleted || streamFailed) return;
          streamFailed = true;
          try {
            streamController.abort();
          } catch {
            // Already aborted.
          }
        }, STREAM_IDLE_TIMEOUT_MS);
      };
      armIdleWatchdog();

      while (true) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          disarmIdleWatchdog();
          throw err;
        }
        // Any byte — including a heartbeat comment line — proves the link lives.
        armIdleWatchdog();
        const { done, value } = chunk;
        if (done) {
          disarmIdleWatchdog();
          buf += decoder.decode();
          if (buf.trim()) flushLines(buf.split('\n'));
          break;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        flushLines(lines);
      }
      disarmIdleWatchdog();

      // Decide from the explicit flags the event handlers maintain, not from
      // control flow. The old sequence was:
      //   `if (streamFailed) return;`       → skipped persistence entirely
      //   `if (!streamCompleted) throw ...` → threw on a clean-but-flagless end
      // so a turn whose `done` event had already been handled still ended in the
      // catch block, which replaced the visible answer with an error string.
      // Remember truncation on the stored message too, so reloading the
      // conversation does not silently present a clipped answer as complete.
      if (!streamCompleted && !streamFailed) {
        // The stream ended without a terminal event. Abnormal, but whatever text
        // is already on screen is real, so keep it rather than discard it.
        streamFailed = true;
      }

      // Wire copy/retry BEFORE any early return below.
      //
      // The `error` event sets streamFailed and the server always follows it with
      // a `done`, and `case 'done'` reveals `.message-actions`. Binding after the
      // `if (streamFailed) return;` below therefore produced a Retry/Copy row that
      // was visible, focusable and completely inert on every upstream failure
      // (401/429/400/5xx/empty answer) — the only way out was a page reload.
      asstDiv.querySelector('.copy-btn').addEventListener('click', () => {
        navigator.clipboard.writeText(fullContent).then(() => showToast(t('app.copied')));
      });
      // The plain copy above is the answer text alone. This one exports the
      // whole turn — sources, usage, thinking — as Markdown, which is the form
      // that survives being pasted into a document.
      //
      // Reads the run's own stored message at click time rather than capturing
      // it here: on the success path that message is written further down, and
      // on a failed or stopped turn there is none, so the on-screen text is the
      // honest fallback. Bound before the early return so the button is live in
      // every one of those cases.
      asstDiv.querySelector('.md-btn')?.addEventListener('click', () => {
        const stored = (conv.messages || []).find((m) => m.runId === singleRunId);
        const payload = stored || { role: 'assistant', content: fullContent };
        navigator.clipboard
          .writeText(messageToMarkdown(payload))
          .then(() => showToast(t('app.copiedMarkdown')));
      });
      asstDiv.querySelector('.retry-btn').addEventListener('click', () => {
        // Look up at click time: the stored message is written after this
        // listener is bound. Missing entry keeps the last-turn fallback.
        retryConversation(conv, messageListUi.messageForNode(asstDiv));
      });

      if (streamFailed) {
        // The `error` event handler persists the partial answer itself; this
        // covers the flagless-end case above.
        if (!assistantPersisted && (fullContent || thinkingContent)) {
          persistAssistantTurn('failed', fullContent || t('app.stoppedContent'));
        }
        return;
      }
      if (persistAssistantTurn('completed', fullContent) && answerUsage)
        recordUsage(selectedModel, answerUsage);
    } catch (err) {
      // Same reasoning as the 'error' event branch: repaint the final text
      // before dropping the throttled painter, so the bubble matches what gets
      // persisted instead of staying in the interim plain-text form.
      if (streamRenderer) streamRenderer.flush(fullContent, { sources: searchSources });
      if (err.name === 'AbortError' || streamController.signal.aborted) {
        streamAborted = true;
        // 用户手动停止时同样补一次收尾渲染（含断流导致的提前退出）。
        if (thinkingContent) thinkingWriter.flush(thinkingContent);
        // Persist partial response if we received any tokens
        if (fullContent || thinkingContent) {
          persistAssistantTurn('stopped', fullContent || t('app.stoppedContent'));
        } else {
          // Remove empty assistant shell typing state on full cancel
          const contentDiv = asstDiv.querySelector('.message-content');
          if (contentDiv) {
            contentDiv.innerHTML =
              '<div style="color:var(--text-muted);font-size:13px">' +
              t('app.stoppedGenerating') +
              '</div>';
          }
        }
        showToast(t('app.stoppedGenerating'));
      } else {
        const friendlyMsg = friendlyError(err);
        showToast(friendlyMsg);
        // A transport drop is not a reason to delete the answer the user is
        // reading. Keep the streamed text, append the failure marker, and persist
        // the partial content; fall back to an error-only message when the stream
        // died before producing anything.
        const errContentDiv = asstDiv.querySelector('.message-content');
        if (fullContent) {
          if (errContentDiv) {
            const errLine = document.createElement('div');
            errLine.style.color = 'var(--danger)';
            errLine.textContent = `${t('app.errorPrefix')}${friendlyMsg}`;
            errContentDiv.appendChild(errLine);
          }
          persistAssistantTurn('failed', fullContent);
        } else {
          if (errContentDiv) {
            errContentDiv.innerHTML = `<div style="color:var(--danger)">${t('app.errorPrefix')}${escapeHtml(friendlyMsg)}</div>`;
          }
          persistAssistantTurn('failed', `${t('app.errorPrefix')}${friendlyMsg}`);
        }
        scrollBottom();
      }
    } finally {
      const singleEndedAt = Date.now();
      const singleStatus = streamCompleted
        ? 'completed'
        : streamAborted || streamController.signal.aborted
          ? 'stopped'
          : 'failed';
      // Must not throw before the cleanup below: a failed run-log write used to
      // strand the UI in the streaming state (send button stuck on 停止).
      try {
        await window.HLabsStorage.saveRun({
          id: singleRunId,
          conversationId: conv.id,
          modelId: selectedModel,
          status: singleStatus,
          startedAt: singleStartedAt,
          endedAt: singleEndedAt,
          durationMs: singleEndedAt - singleStartedAt,
          createdAt: singleStartedAt,
        });
      } catch (runErr) {
        console.error('saveRun (final) failed', runErr);
      }
      // Only clear streaming flags if we still own the controller (no newer stream).
      if (state.abortController === streamController) {
        state.isStreaming = false;
        state.abortController = null;
        updateSendBtn();
        setStreamingMode(false);
      }
      renderHistory();
      scrollBottom();
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  //  APP MODE (chat only)
  // ═══════════════════════════════════════════════════════════════════
  async function setAppMode() {
    // Chat-oriented defaults only. 代码模式在独立的 /harness/ 分支内。
    state.thinkingDepth = normalizeDepthForModel(state.model, currentMeta()?.chatEffort);
    state.appMode = 'chat';
    dom.inputContent.setAttribute('placeholder', t('app.inputPlaceholder'));
    closeComposerMenus();
    updateChipStates();
    renderHistory();
    renderMessages();
    applyLayout(getConv() ? 'chat' : 'welcome');
    updateSendBtn();
  }

  // ═══════════════════════════════════════════════════════════════════
  //  INIT
  // ═══════════════════════════════════════════════════════════════════
  async function init() {
    dom.inputContent.setAttribute('contenteditable', 'false');
    dom.inputContent.setAttribute('aria-disabled', 'true');
    dom.inputContent.setAttribute('placeholder', t('app.loadingLocal'));
    // 历史列表先置 loading，避免空白被误判为“无数据”
    state.historyLoading = true;
    state.historyError = null;
    renderHistory();
    // 监听 blocked 事件，给出可操作提示
    document.addEventListener('hlabs:storage-blocked', () => {
      state.historyLoading = false;
      state.historyError = t('app.upgradeBlockedByTabs');
      renderHistory();
      showToast('请关闭其他标签页后刷新');
    });
    // 代码模式入口是否可用：/api/health 的 codeModeEnabled 写入全局标记，
    // 由 mode-capsule.js 消费（与联网搜索状态共用同一次探测，不重复请求）。
    // 探测失败保持 null：入口按「未知」处理，不因一次探测失败而封掉。
    void probeHealth().then((data) => {
      window.__hlabsCodeModeEnabled = data ? data.codeModeEnabled !== false : null;
      document.dispatchEvent(
        new CustomEvent('hlabs:code-mode-available', {
          detail: { enabled: window.__hlabsCodeModeEnabled },
        })
      );
    });
    let storageState;
    try {
      storageState = await window.HLabsStorage.init();
      // The first sync runs after local state is ready. Never block first paint on the device API.
    } catch (e) {
      // Distinguish the three IndexedDB failures that need DIFFERENT advice.
      // A VersionError means the on-disk database is newer than this build:
      // reloading cannot help, and retrying forever will not either — the user
      // has to open the newer app. Telling them "retry" there is actively
      // misleading, and this path previously surfaced the raw exception text.
      const msg = e?.message || String(e);
      const isBlocked = /blocked by another tab/i.test(msg);
      const isVersionError = e?.name === 'VersionError' || /VersionError/i.test(msg);
      state.historyLoading = false;
      state.historyError = isBlocked
        ? t('app.upgradeBlockedHint')
        : isVersionError
          ? t('app.dbVersionTooNew')
          : msg || t('app.initFailedRetry');
      renderHistory();
      throw e;
    }
    // 首屏分阶段：先取轻量 headers 立即渲染历史，再并行拉设置与 active 全量
    const headersPromise = window.HLabsStorage.listConversationHeaders
      ? window.HLabsStorage.listConversationHeaders(null, HISTORY_PAGE_SIZE, 0)
      : window.HLabsStorage.listConversations(null, HISTORY_PAGE_SIZE, 0);
    const settingsPromise = window.HLabsStorage.getSettings
      ? window.HLabsStorage.getSettings(
          [
            'personalization',
            'profile',
            'memoryEnabled',
            'modelSettings',
            'webSearch',
            'usageStats',
            'customPrices',
            'pinnedChats',
            'deepResearch',
          ],
          {
            personalization: { tone: 'default', customInstructions: '' },
            profile: { nickname: '', occupation: '', details: '' },
            memoryEnabled: true,
            modelSettings: { disabledModels: [], customProviders: [] },
            // null（而非默认值）以便识别旧版 localStorage 开关并迁移。
            webSearch: null,
            // 本机累计的 token 用量（device-local，不参与同步）。
            usageStats: {},
            // 手动填写单价，目录不可达或本地模型时的兜底。
            customPrices: {},
            // 深度研究档位偏好（armed 不持久化）。
            deepResearch: null,
          }
        )
      : Promise.all([
          window.HLabsStorage.getSetting('personalization', {
            tone: 'default',
            customInstructions: '',
          }),
          window.HLabsStorage.getSetting('profile', { nickname: '', occupation: '', details: '' }),
          window.HLabsStorage.getSetting('memoryEnabled', true),
          window.HLabsStorage.getSetting('modelSettings', {
            disabledModels: [],
            customProviders: [],
          }),
          window.HLabsStorage.getSetting('webSearch', null),
          window.HLabsStorage.getSetting('usageStats', {}),
          window.HLabsStorage.getSetting('customPrices', {}),
        ]).then(
          ([
            personalization,
            profile,
            memoryEnabled,
            modelSettings,
            webSearch,
            usageStats,
            customPrices,
          ]) => ({
            personalization,
            profile,
            memoryEnabled,
            modelSettings,
            webSearch,
            usageStats,
            customPrices,
          })
        );
    const memoriesPromise = window.HLabsStorage.listMemories();
    let headers = [];
    let headerLoadError = null;
    try {
      headers = await headersPromise;
      state.historyHasMore = headers.length === HISTORY_PAGE_SIZE;
      try {
        const total = window.HLabsStorage.countConversations
          ? await window.HLabsStorage.countConversations()
          : null;
        if (total != null && total > headers.length)
          state.historyTotalHint = t('app.historyLoadedOf', { n: headers.length, total });
        else state.historyTotalHint = null;
      } catch {
        state.historyTotalHint = null;
      }
    } catch (e) {
      console.warn('listConversationHeaders failed, fallback to listConversations', e);
      headerLoadError = e;
      try {
        const fallback = await window.HLabsStorage.listConversations(null, HISTORY_PAGE_SIZE, 0);
        // 降级时 headers 仍需映射为轻量结构，避免后续渲染假设
        headers = fallback.map((c) => ({
          id: c.id,
          title: c.title,
          updatedAt: c.updatedAt,
          createdAt: c.createdAt,
          projectId: c.projectId,
          messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
          messages: c.messages,
        }));
        state.historyHasMore = fallback.length === HISTORY_PAGE_SIZE;
        headerLoadError = null;
      } catch (e2) {
        console.warn('fallback listConversations also failed', e2);
        headers = [];
        headerLoadError = e2;
      }
    }
    state.historyLoading = false;
    if (headerLoadError) {
      state.historyError = headerLoadError.message || '历史加载失败';
      state.conversations = [];
    } else {
      state.historyError = null;
      state.conversations = headers;
    }
    invalidateConvIndex();
    renderHistory();
    // 后台补全 active 全量与设置，不阻塞首屏
    const [settings, memories, activeFull] = await Promise.all([
      settingsPromise,
      memoriesPromise,
      storageState.activeConversationId
        ? window.HLabsStorage.getConversation(storageState.activeConversationId).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (activeFull) {
      const idx = state.conversations.findIndex((c) => c.id === activeFull.id);
      if (idx >= 0) state.conversations[idx] = activeFull;
      else state.conversations.unshift(activeFull);
      invalidateConvIndex();
      renderHistory();
    }
    invalidateConvIndex();
    // Projects (= folders): init() already returns the persisted rows and the
    // last active folder. The previous code hard-coded the default here, so a
    // user's folder choice could never survive a reload.
    state.projects = Array.isArray(storageState.projects) ? storageState.projects : [];
    state.activeProjectId =
      storageState.activeProjectId &&
      state.projects.some((project) => project.id === storageState.activeProjectId)
        ? storageState.activeProjectId
        : DEFAULT_PROJECT_ID;
    renderProjectBar();
    adoptSettings(settings);
    state.memories = memories;
    state.appMode = 'chat';
    state.activeId = storageState.activeConversationId;
    // Compatibility with the first KB build: it pre-created an empty
    // conversation as soon as a folder was chosen, which replaced the real
    // welcome screen with the bare in-chat layout. Move that selection back to
    // the pending-draft flow and drop the empty auto-created shells.
    const legacyEmptyKb = state.conversations.filter(
      (c) => knowledgeBaseForConversation(c) && Array.isArray(c.messages) && c.messages.length === 0
    );
    if (legacyEmptyKb.length > 0) {
      const activeLegacy = legacyEmptyKb.find((c) => c.id === state.activeId);
      if (activeLegacy) {
        knowledgeBaseDraft = knowledgeBaseForConversation(activeLegacy);
        state.activeId = null;
        void window.HLabsStorage.setSetting('activeConversationId', null).catch(() => {});
        if (location.pathname.startsWith('/c/')) history.replaceState(null, '', '/');
      }
      const legacyIds = new Set(legacyEmptyKb.map((c) => c.id));
      state.conversations = state.conversations.filter((c) => !legacyIds.has(c.id));
      invalidateConvIndex();
      renderHistory();
      for (const c of legacyEmptyKb) {
        void window.HLabsStorage.deleteConversation(c.id).catch(() => {});
      }
    }
    state.storageReady = true;
    state.persistentStorage = storageState.persistentStorage ?? null;
    // 跨版本（网页版 ⇄ 桌面版）Chat 数据同步：共享存储拉取/推送。
    try {
      window.HLabsSync?.start?.();
    } catch (err) {
      console.warn('[HLabsSync] start failed', err);
    }
    if (storageState.migration?.migrated) {
      showToast(`${window.HLabsUtils.t('app.migrated', { n: storageState.migration.count })}`);
    }
    await loadModels();
    void enrichConfiguredModels();
    void loadModelPrices();
    document.dispatchEvent(new CustomEvent('hlabs:model-change'));
    // Chat defaults first, then route may restore Work and override appMode.
    await setAppMode();
    await handleRoute();
    // If route restored Work after setAppMode, keep top bar in sync.
    updateTopBar();

    // Refresh view when switching back from work mode
    document.addEventListener('app:refresh-view', () => {
      if (state.appMode === 'chat') {
        applyLayout(getConv() ? 'chat' : 'welcome');
        renderMessages();
        renderHistory();
        scrollBottom(true);
      }
    });

    document
      .getElementById('search-results-close')
      ?.addEventListener('click', closeSearchResultsDrawer);
    document
      .getElementById('search-results-backdrop')
      ?.addEventListener('click', closeSearchResultsDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSearchResultsDrawer();
    });

    window.addEventListener('popstate', handleRoute);

    // Restore last active conversation if at root path
    if (!codePanel && location.pathname === '/' && state.activeId) {
      const conv = state.conversations.find((c) => c.id === state.activeId);
      if (conv) {
        navigateTo('/c/' + state.activeId);
      }
    }

    initChipStates();

    document.querySelectorAll('.group-toggle').forEach((button) => {
      const content = document.getElementById(button.getAttribute('aria-controls'));
      button.onclick = () => {
        content.hidden = !content.hidden;
        button.setAttribute('aria-expanded', String(!content.hidden));
      };
    });
    document.getElementById('group-dates').onclick = (event) => {
      const grouped = dom.historyList.classList.toggle('show-dates');
      event.currentTarget.setAttribute('aria-pressed', String(grouped));
    };
    document.querySelectorAll('.sidebar-header [data-work-panel]').forEach((button) => {
      button.onclick = () => {
        closeMobileSidebar();
        openSettingsModal(button.dataset.workPanel);
      };
    });
    document.querySelectorAll('.starters button').forEach((button) => {
      button.onclick = () => applyPromptToComposer(button.textContent.trim());
    });

    // Sidebar: mobile starts collapsed unless that device explicitly opened it;
    // desktop keeps its own preference so the two breakpoints never fight.
    const MOBILE_SIDEBAR_QUERY = window.matchMedia('(max-width: 768px)');
    const sidebarIsMobile = () => MOBILE_SIDEBAR_QUERY.matches;
    const sidebarStorageKey = () =>
      sidebarIsMobile() ? 'hlabs_sidebar_collapsed_mobile' : 'hlabs_sidebar_collapsed';
    const applySidebarPreference = () => {
      const stored = localStorage.getItem(sidebarStorageKey());
      const collapsed = stored === null ? sidebarIsMobile() : stored === '1';
      dom.sidebar.classList.toggle('collapsed', collapsed);
    };
    applySidebarPreference();
    // Enable transitions after initial state is locked (prevents flash on load)
    requestAnimationFrame(() => {
      dom.sidebar.classList.add('animated');
    });
    // 移动端侧栏遮罩：侧栏可见即显示，点遮罩/Escape 收回（桌面端 hidden 无副作用）
    const sidebarScrim = document.getElementById('sidebar-scrim');
    const syncSidebarScrim = () => {
      if (!sidebarScrim) return;
      const open = !dom.sidebar.classList.contains('collapsed');
      const mobile = sidebarIsMobile();
      sidebarScrim.hidden = !mobile || !open;
      sidebarScrim.classList.toggle('is-visible', mobile && open);
    };
    const setSidebarCollapsed = (collapsed, { persist = true } = {}) => {
      dom.sidebar.classList.toggle('collapsed', collapsed);
      if (persist) localStorage.setItem(sidebarStorageKey(), collapsed ? '1' : '0');
      syncSidebarScrim();
      updateNavPosition();
    };
    const closeMobileSidebar = () => {
      if (!sidebarIsMobile() || dom.sidebar.classList.contains('collapsed')) return;
      setSidebarCollapsed(true);
    };
    document.getElementById('pin-list').addEventListener('click', (event) => {
      if (event.target.closest('button:first-child')) closeMobileSidebar();
    });
    sidebarScrim?.addEventListener('click', () => setSidebarCollapsed(true));
    window.addEventListener('resize', syncSidebarScrim);
    dom.sidebarToggle.addEventListener('click', () =>
      setSidebarCollapsed(!dom.sidebar.classList.contains('collapsed'))
    );
    MOBILE_SIDEBAR_QUERY.addEventListener('change', () => {
      applySidebarPreference();
      syncSidebarScrim();
      updateNavPosition();
    });
    syncSidebarScrim();

    // Update floating nav position based on sidebar state
    function updateNavPosition() {
      const nav = document.querySelector('.nav-float');
      if (!nav) return;
      const collapsed = dom.sidebar.classList.contains('collapsed');
      nav.style.left = collapsed ? '16px' : '300px';
      nav.style.display = collapsed ? 'flex' : 'none';
    }
    // Run on init
    updateNavPosition();

    // New chat
    dom.newChatBtn.addEventListener('click', () => {
      closeMobileSidebar();
      void startNewSession();
    });

    document.getElementById('other-projects')?.addEventListener('click', async (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const id = button.closest('[data-project-id]').dataset.projectId;
      const conversation = button.dataset.conversationId;
      closeMobileSidebar();
      await switchProject(id);
      if (conversation && state.activeProjectId === id) switchConv(conversation);
    });

    // Project (= folder) switcher: create/manage live in the same select, so the
    // bar keeps a single control instead of pairing it with a gear button.
    if (dom.projectSelect) {
      dom.projectSelect.addEventListener('change', () => {
        const value = dom.projectSelect.value;
        if (value === '__new__') {
          // Revert immediately: the select must never sit on the action entry
          // while the create runs (or after it is cancelled).
          dom.projectSelect.value = state.activeProjectId;
          closeMobileSidebar();
          void createProject();
          return;
        }
        if (value === '__manage__') {
          dom.projectSelect.value = state.activeProjectId;
          closeMobileSidebar();
          openSettingsModal('projects');
          return;
        }
        closeMobileSidebar();
        void switchProject(value);
      });
    }

    // Picking a conversation from the mobile drawer should reveal the chat.
    dom.historyList?.addEventListener('click', (event) => {
      if (event.target.closest?.('button, a, input')) return;
      if (event.target.closest?.('.history-item')) closeMobileSidebar();
    });
    dom.historyList?.addEventListener('keydown', (event) => {
      if (event.target.closest?.('button, a, input')) return;
      if ((event.key === 'Enter' || event.key === ' ') && event.target.closest?.('.history-item')) {
        closeMobileSidebar();
      }
    });
    dom.searchTrigger?.addEventListener('click', closeMobileSidebar);

    // 首启向导：欢迎页和缺失模型提示都进入同一张轻量连接面板。
    document.addEventListener('click', (e) => {
      if (!e.target.closest?.('.setup-connect-btn, #composer-connect-btn')) return;
      window.HLabsModelSettingsUi.openSetupWizard();
    });

    // Floating nav buttons
    document
      .getElementById('nav-toggle')
      ?.addEventListener('click', () =>
        setSidebarCollapsed(!dom.sidebar.classList.contains('collapsed'))
      );
    document
      .getElementById('nav-new-chat')
      ?.addEventListener('click', () => void startNewSession());

    window.HLabsSearchModal.create({
      state,
      searchTrigger: dom.searchTrigger,
      DEFAULT_PROJECT_ID,
      projectLabel,
      renderProjectBar,
      refreshHistory,
      switchConv,
      trapFocus,
      setModalBackgroundInert,
    });

    window.addEventListener('hashchange', () => {
      if (location.hash !== '#settings') return;
      openSettingsModal();
      history.replaceState(null, '', location.pathname + location.search);
    });

    // Input keydown
    let composerIsComposing = false;
    function normalizeComposerEmpty() {
      const el = dom.inputContent;
      if (!el) return;
      if (!el.textContent.replace(/\u200B/g, '').trim()) el.innerHTML = '';
    }
    dom.inputContent.addEventListener('input', () => {
      normalizeComposerEmpty();
      updateSendBtn();
    });
    dom.inputContent.addEventListener('compositionstart', () => {
      composerIsComposing = true;
    });
    dom.inputContent.addEventListener('compositionend', () => {
      composerIsComposing = false;
    });
    dom.inputContent.addEventListener('blur', () => {
      composerIsComposing = false;
    });
    dom.inputContent.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        if (e.isComposing || composerIsComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (isActiveStreamLocked()) return; // 当前会话流式中 Enter 忽略
        if (!dom.sendBtn.disabled) doSend();
      }
    });

    // Send
    dom.sendBtn.addEventListener('click', () => {
      if (isActiveStreamLocked()) {
        stopStreaming();
        return;
      }
      doSend();
    });

    // The plus opens the two-item menu again: attachments + deep research.
    // The old direct file-picker shortcut came back when the menu was left
    // with one row; the deep-research armed toggle needs the menu back.
    dom.toolsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openToolsMenu();
    });
    dom.toolsMenu?.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = e.target.closest('button');
      if (!item || item.disabled) return;
      if (item.dataset.workPanel) {
        closeComposerMenus();
        openSettingsModal(item.dataset.workPanel);
        return;
      }
      if (item.id === 'tools-menu-compare') {
        closeComposerMenus();
        choices.open();
        return;
      }
      if (item.id === 'tools-menu-attach') {
        closeComposerMenus();
        dom.fileInput.click();
        return;
      }
      if (item.id === 'tools-menu-research') {
        closeComposerMenus();
        toggleDeepResearchArmed();
      }
    });
    // Clicking the armed pill disarms it — a one-click undo, same as ChatGPT.
    dom.researchModeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDeepResearchArmed();
    });
    dom.searchToggleBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleWebSearchFromComposer();
    });
    dom.searchActiveBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleWebSearchFromComposer();
    });
    renderSearchToggle();
    dom.fileInput.addEventListener('change', async (e) => {
      await handleFiles(e.target.files);
      e.target.value = '';
    });

    // Drag-drop
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      if (e.defaultPrevented) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if (e.dataTransfer.files.length) {
        const files = Array.from(e.dataTransfer.files);
        void handleFiles(files);
      }
    });

    // Paste image / paste as plain text
    dom.inputContent.addEventListener('paste', (e) => {
      const clipboard = e.clipboardData;
      if (!clipboard) return;
      for (const item of clipboard.items) {
        if (item.type.startsWith('image/') || item.type.startsWith('video/')) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) handleFiles([file]);
          return;
        }
      }
      // 富文本剪贴板会携带来源页的内联样式(如背景色),contenteditable
      // 默认原样嵌入;统一降级为纯文本,按行插入与 Shift+Enter 的 <br> 一致
      const text = clipboard.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      lines.forEach((line, i) => {
        if (i > 0) document.execCommand('insertLineBreak');
        if (line) document.execCommand('insertText', false, line);
      });
    });

    // Code button delegation (copy + download via Map ids)
    dom.messages.addEventListener('click', (e) => {
      const btn = e.target.closest('.code-btn');
      if (!btn) return;
      const code = codeBlocks.get(btn.dataset.codeId);
      if (code == null) return;
      if (btn.classList.contains('copy-code-btn')) {
        navigator.clipboard.writeText(code).then(() => showToast(t('app.codeCopied')));
      } else if (btn.classList.contains('download-code-btn')) {
        const lang = btn.dataset.lang || 'code';
        const blob = new Blob([code], { type: 'text/plain' });
        const url = trackObjectUrl(URL.createObjectURL(blob));
        const a = document.createElement('a');
        a.href = url;
        a.download = `code.${lang === 'code' ? 'txt' : lang}`;
        a.click();
        releaseObjectUrl(url);
      }
    });

    // Close popovers on outside click
    document.addEventListener('click', (e) => {
      if (
        !e.target.closest?.('.composer-menu') &&
        !e.target.closest?.('#model-control-btn') &&
        !e.target.closest?.('#tools-btn')
      )
        closeComposerMenus();
    });

    // Scroll tracking
    initScrollTracking();
    const flushOnHide = () => {
      // 同步刷盘，避免 50ms debounce 内刷新丢尾条。
      // (旧实现还在这里把最近 5 条会话 JSON 写进 sessionStorage 作"兜底备份"，
      //  但那个键全仓从未被读取——纯写入、零收益，且每次切标签页都要在主线程
      //  序列化含 base64 图片的会话数据。已删除。)
      persist({ immediate: true });
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnHide();
    });
    window.addEventListener('pagehide', () => {
      releaseAllObjectUrls();
      flushOnHide();
    });
    window.addEventListener('beforeunload', () => {
      // beforeunload 是刷新前最后可同步时机，立即刷盘
      try {
        persist({ immediate: true });
      } catch {
        /* ignore: best-effort, failure is non-fatal */
      }
    });

    // 主题偏好存在 localStorage（hlabs_theme），首帧由 theme-boot.js 解析。
    // 旧 build 曾在这里 removeItem('hlabs_theme')（V1 只有浅色）；深色模式
    // 落地后不再清除，改成把设置面板里的三态控件接上。
    initSettingsPopover();
    initThemeChoice();
    window.HLabsProfile?.mount({
      closeMobileSidebar,
      openSettingsModal,
      onProfileChange(profile) {
        state.profile = profile;
        refreshWelcomeSetup();
      },
    }).catch((error) => console.warn('HLabs profile unavailable', error));
    if (codePanel) {
      openSettingsModal(codePanel === 'settings' ? undefined : codePanel);
    } else if (['#settings', '#memory', '#personalization'].includes(location.hash)) {
      openSettingsModal(location.hash === '#settings' ? undefined : location.hash.slice(1));
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  // ─── Model and thinking menus (separate buttons) ─────────────────

  function openModeMenu(view, triggerBtn) {
    if (!dom.modeControlMenu || !triggerBtn) return;
    const alreadyOpen = !dom.modeControlMenu.hidden && dom.modeControlMenu.dataset.view === view;
    closeComposerMenus();
    if (alreadyOpen) return;
    renderModeControlMenu(view);
    dom.modeControlMenu.hidden = false;
    triggerBtn.setAttribute('aria-expanded', 'true');
  }

  function initModelSelector() {
    if (!dom.modeControlMenu || dom.modeControlMenu.dataset.ready === '1') return;
    dom.modeControlMenu.dataset.ready = '1';

    if (dom.modeControlBtn) {
      dom.modeControlBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        // One control owns both model and reasoning depth. The flat model list
        // is a submenu; depth is no longer a permanent chip in the toolbar.
        openModeMenu('root', dom.modeControlBtn);
      });
    }

    const saveEffort = () => {
      const meta = currentMeta();
      if (!meta || meta.chatEffort === state.thinkingDepth) return;
      meta.chatEffort = state.thinkingDepth;
      const efforts = readChatEfforts();
      const key = effortKey(meta.providerId, meta.id);
      if (meta.chatEffort === 'none') delete efforts[key];
      else efforts[key] = meta.chatEffort;
      localStorage.setItem(chatEffortsKey, JSON.stringify(efforts));
    };
    dom.modeControlMenu.addEventListener('input', (event) => {
      if (event.target.type !== 'range') return;
      const depth = allowedDepths()[event.target.valueAsNumber];
      if (!depth) return;
      paintDepth(depth);
      state.thinkingDepth = depth;
      saveEffort();
    });
    dom.modeControlMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const opt = e.target.closest('button');
      if (!opt) return;
      if (opt.dataset.action === 'open-settings') {
        closeComposerMenus();
        openSettingsModal('models');
        return;
      }
      if (opt.dataset.section) {
        renderModeControlMenu(opt.dataset.section);
        return;
      }
      if (opt.dataset.depth) {
        if (!allowedDepths().includes(opt.dataset.depth)) return;
        state.thinkingDepth = opt.dataset.depth;
        saveEffort();
        updateChipStates();
        closeComposerMenus();
        return;
      }
      const model = opt.dataset.model;
      const meta = state.modelList.find((item) => item.id === model);
      if (meta?.available === false) {
        showToast(t('app.noApiKey'));
        return;
      }
      if (model && model !== state.model) {
        state.model = model;
        localStorage.setItem('hlabs_model', model);
        updateModelDependentUI();
        // Keep syncing the model selection without writing a global effort.
        void window.HLabsStorage.setSetting('modelSettings', state.modelSettings).catch(() => {});
      }
      closeComposerMenus();
    });
    updateChipStates();
  }

  // The model catalog is entirely client-side: user-configured custom providers.
  function loadModels() {
    state._baseModelList = [];
    state.modelList = [];
    applyModelSettings();
    const firstAvail = state.modelList.find((m) => m.available !== false) || null;
    // Restore the user's last-selected model across refreshes when it still exists.
    const saved = localStorage.getItem('hlabs_model');
    const savedAvail = state.modelList.find((m) => m.id === saved && m.available !== false) || null;
    state.model = savedAvail ? savedAvail.id : firstAvail ? firstAvail.id : null;
    if (state.model) localStorage.setItem('hlabs_model', state.model);
    initModelSelector();
    updateModelDependentUI();
    return Promise.resolve();
  }

  // Apply localStorage modelSettings to modelList: drop disabled, add custom provider models
  function applyModelSettings() {
    if (!Array.isArray(state.modelList)) return;
    const settings = getModelSettings();
    const efforts = readChatEfforts();
    state.modelList = state.modelList.filter((m) => !settings.disabledModels.includes(m.id));
    if (Array.isArray(settings.customProviders)) {
      for (const provider of settings.customProviders) {
        if (settings.disabledModels.includes(provider.id)) continue;
        if (!Array.isArray(provider.models)) continue;
        for (const m of provider.models) {
          if (settings.disabledModels.includes(m.id)) continue;
          state.modelList.push({
            id: m.id,
            displayName: m.displayName || m.id,
            provider: provider.name,
            category: 'Chat',
            contextLength: m.contextLength || '64K',
            price: t('app.priceCustom'),
            capabilities: [t('app.conversations')],
            providerId: provider.id,
            chatEffort: window.HLabsUtils.normalizeThinkingDepth(
              m,
              efforts[effortKey(provider.id, m.id)]
            ),
            thinking: m.thinking !== false,
            icon: '🔌',
            available: true,
            custom: true,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            apiFormat: provider.apiFormat,
            ...(Array.isArray(m.inputTypes) ? { inputTypes: m.inputTypes } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
            ...(Array.isArray(m.thinkingLevels) && m.thinkingLevels.length
              ? { thinkingLevels: m.thinkingLevels }
              : {}),
          });
        }
      }
    }
  }

  // Translate static markup baked into index.html (data-i18n attributes).
  window.HLabsUtils.applyStaticI18n(document);

  // Chat knowledge-base manager lives in /js/chat-kb.js; this bridge gives it
  // only the operations it needs, so it cannot reach into Chat state directly.
  chatKbUi = window.HLabsChatKb
    ? window.HLabsChatKb.init({
        t,
        escapeHtml,
        escapeAttr,
        authHeaders,
        showToast,
        trapFocus,
        setModalBackgroundInert,
        getConversation: () => getConv(),
        getKnowledgeBase: () => knowledgeBaseForUi(),
        startConversation: (kb) => void enterKnowledgeBaseWelcome(kb),
        bindConversation: (kb) => bindKnowledgeBaseToCurrentConversation(kb),
        clearConversation: () => clearKnowledgeBaseFromCurrentConversation(),
      })
    : null;

  init().catch((error) => {
    console.error(error);
    state.storageReady = false;
    state.historyLoading = false;
    const msg = error?.message || t('app.indexeddbFailed');
    const isBlocked = /blocked by another tab/i.test(msg);
    state.historyError = isBlocked ? t('app.upgradeBlockedHint') : msg;
    renderHistory();
    dom.inputContent.setAttribute('contenteditable', 'false');
    dom.inputContent.setAttribute('placeholder', t('app.storageInitFailed'));
    const retryBtn = isBlocked
      ? `<button type="button" id="storage-retry-btn" style="margin-top:12px;padding:8px 14px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);cursor:pointer">${t('app.retryShort')}</button>`
      : '';
    const hint = isBlocked
      ? '<p style="color:var(--text-muted);margin-top:8px;font-size:13px">提示：关闭所有 ' +
        location.host +
        ' 标签，仅保留一个后刷新</p>'
      : `<p style="color:var(--text-muted);margin-top:8px;font-size:13px">${t('app.storageRetryHint')}</p>`;
    dom.messages.innerHTML = `<div class="welcome"><h1>${t('app.cannotLoad')}</h1><p style="color:var(--text-muted);margin-top:8px">${escapeHtml(msg)}</p>${hint}${retryBtn}</div>`;
    document
      .getElementById('storage-retry-btn')
      ?.addEventListener('click', () => location.reload());
    showToast(isBlocked ? t('app.closeOtherTabsThenRetry') : t('app.initFailedRetry'));
  });
})();
