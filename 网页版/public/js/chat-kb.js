/* Chat knowledge base UI: sidebar manager, local-folder chooser, bound-conversation strip. */
(function () {
  'use strict';

  const STORAGE_KEY = 'hlabs_chat_knowledge_bases_v1';
  const ICONS = {
    book: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6Q6 3 2 5v14q4-2 10 1 6-3 10-1V5q-4-2-10 1v14M12 6v14"/></svg>',
    folder:
      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    folderPlus:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5"/></svg>',
    close:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    chevron:
      '<svg class="chat-kb-dir-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  };

  let bridge = null;
  let overlay = null;
  let modalCard = null;
  let navButton = null;
  let countBadge = null;
  let contextEl = null;
  let contextNameEl = null;
  let returnFocus = null;
  let initialized = false;
  const view = {
    mode: 'list',
    bindMode: false,
    kbs: [],
    browse: null,
    draft: '',
    draftDirty: false,
    loading: false,
    busy: false,
    error: '',
    showHidden: false,
    browseSeq: 0,
  };

  function basename(value) {
    const text = String(value || '');
    const clean = text.replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean || text;
  }

  function newId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function')
      return window.crypto.randomUUID();
    return 'kb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function normalizeKnowledgeBases(value) {
    let parsed = value;
    if (typeof value === 'string') {
      try {
        parsed = JSON.parse(value);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(parsed)) return [];
    const seenPaths = new Set();
    const list = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const path = typeof item.path === 'string' ? item.path.trim() : '';
      if (id === '' || path === '' || seenPaths.has(path)) continue;
      seenPaths.add(path);
      const name =
        typeof item.name === 'string' && item.name.trim() !== ''
          ? item.name.trim()
          : basename(path);
      const addedAt =
        typeof item.addedAt === 'number' && Number.isFinite(item.addedAt) ? item.addedAt : 0;
      list.push({ id, name, path, addedAt });
    }
    return list;
  }

  function normalizeBinding(value) {
    if (!value || typeof value !== 'object') return null;
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    const path = typeof value.path === 'string' ? value.path.trim() : '';
    if (id === '' || path === '') return null;
    const name =
      typeof value.name === 'string' && value.name.trim() !== ''
        ? value.name.trim()
        : basename(path);
    return { id, name, path };
  }

  function upsertKnowledgeBase(list, info) {
    const path = info && typeof info.path === 'string' ? info.path.trim() : '';
    if (path === '') return null;
    const name =
      info && typeof info.name === 'string' && info.name.trim() !== ''
        ? info.name.trim()
        : basename(path);
    const existing = list.find((item) => item.path === path);
    if (existing) {
      const kb = { ...existing, name };
      return { kb, list: list.map((item) => (item === existing ? kb : item)), added: false };
    }
    const id =
      info && typeof info.id === 'string' && info.id.trim() !== '' ? info.id.trim() : newId();
    const kb = { id, name, path, addedAt: Date.now() };
    return { kb, list: [kb, ...list], added: true };
  }

  function loadStoredList() {
    try {
      return normalizeKnowledgeBases(window.localStorage.getItem(STORAGE_KEY));
    } catch {
      return [];
    }
  }

  function persistList(list) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch {
      return false;
    }
  }

  function updateBadge() {
    if (!countBadge) return;
    countBadge.hidden = view.kbs.length === 0;
    countBadge.textContent = view.kbs.length > 0 ? String(view.kbs.length) : '';
  }

  function syncContext() {
    if (!contextEl || !bridge) return;
    const kb = normalizeBinding(
      typeof bridge.getKnowledgeBase === 'function'
        ? bridge.getKnowledgeBase()
        : bridge.getConversation?.()?.knowledgeBase
    );
    if (!kb) {
      contextEl.hidden = true;
      if (contextNameEl) contextNameEl.textContent = '';
      return;
    }
    contextEl.hidden = false;
    if (contextNameEl) {
      contextNameEl.textContent = kb.name;
      contextNameEl.title = kb.path;
    }
  }

  function noticeHtml(message) {
    return bridge.escapeHtml(message);
  }

  function headerHtml(title, description) {
    const { t, escapeHtml, escapeAttr } = bridge;
    return `
      <div class="chat-kb-modal-header">
        <div class="chat-kb-modal-heading">
          <h2 id="chat-kb-modal-title">${escapeHtml(title)}</h2>
          ${description ? `<p>${escapeHtml(description)}</p>` : ''}
        </div>
        <button type="button" class="chat-kb-modal-close" data-action="close" aria-label="${escapeAttr(t('app.chatKbClose'))}">${ICONS.close}</button>
      </div>`;
  }

  function renderList() {
    const { t, escapeHtml, escapeAttr } = bridge;
    view.mode = 'list';
    const useLabel = view.bindMode ? t('app.chatKbUse') : t('app.chatKbStart');
    const rows = view.kbs
      .map((kb) => {
        const id = escapeAttr(kb.id);
        return `
          <div class="chat-kb-row">
            <span class="chat-kb-row-icon">${ICONS.folder}</span>
            <div class="chat-kb-row-info">
              <div class="chat-kb-row-name" title="${escapeAttr(kb.name)}">${escapeHtml(kb.name)}</div>
              <div class="chat-kb-row-path" title="${escapeAttr(kb.path)}">${escapeHtml(kb.path)}</div>
            </div>
            <div class="chat-kb-row-actions">
              <button type="button" class="chat-kb-btn secondary" data-action="use" data-kb-id="${id}">${escapeHtml(useLabel)}</button>
              <button type="button" class="chat-kb-btn ghost danger" data-action="remove" data-kb-id="${id}" aria-label="${escapeAttr(t('app.chatKbRemoveLabel', { name: kb.name }))}">${escapeHtml(t('app.chatKbRemove'))}</button>
            </div>
          </div>`;
      })
      .join('');
    const body =
      view.kbs.length === 0
        ? `
          <div class="chat-kb-empty">
            <span class="chat-kb-empty-icon">${ICONS.book}</span>
            <h3>${escapeHtml(t('app.chatKbEmptyTitle'))}</h3>
            <p>${escapeHtml(t('app.chatKbEmptyDesc'))}</p>
            <button type="button" class="chat-kb-btn primary" data-action="browse">${ICONS.folderPlus}${escapeHtml(t('app.chatKbChoose'))}</button>
          </div>`
        : `
          <div class="chat-kb-toolbar">
            <button type="button" class="chat-kb-btn primary" data-action="browse">${ICONS.folderPlus}${escapeHtml(t('app.chatKbChoose'))}</button>
          </div>
          <div class="chat-kb-list">${rows}</div>
          <p class="chat-kb-list-note">${escapeHtml(t('app.chatKbFolderNote'))} ${escapeHtml(t('app.chatKbRemoveNote'))}</p>`;
    modalCard.innerHTML = `
      ${headerHtml(t('app.chatKbTitle'), t('app.chatKbDescription'))}
      <div class="chat-kb-modal-body">
        ${view.error ? `<div class="chat-kb-notice" role="alert">${noticeHtml(view.error)}</div>` : ''}
        ${body}
      </div>`;
    bindModalActions();
  }

  function renderBrowser() {
    const { t, escapeHtml, escapeAttr } = bridge;
    view.mode = 'browser';
    const browse = view.browse;
    const hiddenText = t('app.chatKbShowHidden');
    const dirs = browse ? browse.directories.filter((dir) => view.showHidden || !dir.hidden) : [];
    const dirRows = dirs
      .map(
        (dir) => `
          <button type="button" class="chat-kb-dir" data-dir-path="${escapeAttr(dir.path)}">
            ${ICONS.folder}<span class="chat-kb-dir-name">${escapeHtml(dir.name)}</span>${ICONS.chevron}
          </button>`
      )
      .join('');
    const dirBody = view.loading
      ? `<div class="chat-kb-dir-loading" role="status">${escapeHtml(t('app.chatKbLoading'))}</div>`
      : dirRows || `<div class="chat-kb-dir-empty">${escapeHtml(t('app.chatKbNoSubdirs'))}</div>`;
    const confirmDisabled = view.loading || view.busy || !browse ? ' disabled' : '';
    const closeDisabled = view.busy ? ' disabled' : '';
    modalCard.innerHTML = `
      ${headerHtml(t('app.chatKbPickerTitle'), t('app.chatKbPickerDesc'))}
      <div class="chat-kb-modal-body">
        ${view.error ? `<div class="chat-kb-notice" role="alert">${noticeHtml(view.error)}</div>` : ''}
        <div class="chat-kb-pathbar">
          <button type="button" class="chat-kb-btn secondary chat-kb-up" data-action="up" title="${escapeAttr(t('app.chatKbUp'))}" aria-label="${escapeAttr(t('app.chatKbUp'))}"${!browse || !browse.parent || view.busy || view.loading ? ' disabled' : ''}>↑</button>
          <input class="chat-kb-path-input" type="text" spellcheck="false" autocomplete="off" aria-label="${escapeAttr(t('app.chatKbPathLabel'))}" value="${escapeAttr(view.draft || (browse && browse.path) || '')}">
          <button type="button" class="chat-kb-btn secondary" data-action="go"${view.busy || view.loading ? ' disabled' : ''}>${escapeHtml(t('app.chatKbGo'))}</button>
        </div>
        <div class="chat-kb-dir-list" aria-live="polite">${dirBody}</div>
      </div>
      <div class="chat-kb-modal-footer">
        <label class="chat-kb-check"><input type="checkbox" data-action="hidden"${view.showHidden ? ' checked' : ''}${view.busy ? ' disabled' : ''}>${escapeHtml(hiddenText)}</label>
        <div class="chat-kb-footer-actions">
          <button type="button" class="chat-kb-btn secondary" data-action="cancel"${closeDisabled}>${escapeHtml(t('app.chatKbCancel'))}</button>
          <button type="button" class="chat-kb-btn primary" data-action="confirm"${confirmDisabled}>${escapeHtml(view.busy ? t('app.chatKbScanning') : t('app.chatKbUseFolder'))}</button>
        </div>
      </div>`;
    bindModalActions();
    const input = modalCard.querySelector('.chat-kb-path-input');
    if (input) {
      input.addEventListener('input', () => {
        view.draft = input.value;
        view.draftDirty = true;
      });
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        submitPath();
      });
    }
  }

  function bindModalActions() {
    const { t } = bridge;
    modalCard.querySelectorAll('[data-action="close"]').forEach((button) => {
      button.addEventListener('click', () => closeModal());
    });
    modalCard.querySelectorAll('[data-action="browse"]').forEach((button) => {
      button.addEventListener('click', openBrowser);
    });
    modalCard.querySelectorAll('[data-action="use"]').forEach((button) => {
      button.addEventListener('click', () => {
        const kb = view.kbs.find((item) => item.id === button.dataset.kbId);
        if (kb) useKnowledgeBase(kb);
      });
    });
    modalCard.querySelectorAll('[data-action="remove"]').forEach((button) => {
      button.addEventListener('click', () => removeKnowledgeBase(button.dataset.kbId));
    });
    modalCard.querySelectorAll('[data-action="up"]').forEach((button) => {
      button.addEventListener('click', () => {
        if (view.browse && view.browse.parent) {
          view.draftDirty = false;
          view.draft = view.browse.parent;
          void loadDirectory(view.browse.parent, true);
        }
      });
    });
    modalCard.querySelectorAll('[data-action="go"]').forEach((button) => {
      button.addEventListener('click', submitPath);
    });
    modalCard.querySelectorAll('[data-action="hidden"]').forEach((checkbox) => {
      checkbox.addEventListener('change', () => {
        view.showHidden = checkbox.checked;
        renderBrowser();
      });
    });
    modalCard.querySelectorAll('[data-action="cancel"]').forEach((button) => {
      button.addEventListener('click', () => {
        if (view.busy) return;
        view.mode = 'list';
        view.error = '';
        renderList();
      });
    });
    modalCard.querySelectorAll('[data-action="confirm"]').forEach((button) => {
      button.addEventListener('click', () => void confirmFolder());
    });
    modalCard.querySelectorAll('[data-dir-path]').forEach((button) => {
      button.addEventListener('click', () => {
        const target = button.dataset.dirPath;
        if (!target || view.busy) return;
        view.draftDirty = false;
        view.draft = target;
        void loadDirectory(target, true);
      });
    });
    // Keep the close icon accessible even on a fresh render.
    modalCard
      .querySelector('.chat-kb-modal-close')
      ?.setAttribute('aria-label', t('app.chatKbClose'));
  }

  function submitPath() {
    if (view.busy) return;
    const input = modalCard.querySelector('.chat-kb-path-input');
    const target = input ? input.value.trim() : view.draft.trim();
    if (!target) {
      view.error = bridge.t('app.chatKbListError');
      renderBrowser();
      return;
    }
    view.draft = target;
    view.draftDirty = false;
    void loadDirectory(target, true);
  }

  async function apiPost(endpoint, payload) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bridge.authHeaders() },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new Error((data && data.error) || bridge.t('app.chatKbListError'));
    }
    return data;
  }

  async function loadDirectory(targetPath, focusInput) {
    const seq = ++view.browseSeq;
    view.loading = true;
    view.error = '';
    view.draft = typeof targetPath === 'string' ? targetPath : view.draft;
    renderBrowser();
    try {
      const data = await apiPost(
        '/api/kb/directories',
        typeof targetPath === 'string' && targetPath !== '' ? { path: targetPath } : {}
      );
      if (seq !== view.browseSeq || view.mode !== 'browser') return;
      view.browse = data;
      if (!view.draftDirty) {
        view.draft = data && typeof data.path === 'string' ? data.path : view.draft;
      }
      view.loading = false;
      renderBrowser();
      if (focusInput) {
        modalCard.querySelector('.chat-kb-path-input')?.focus();
      }
    } catch (error) {
      if (seq !== view.browseSeq || view.mode !== 'browser') return;
      view.loading = false;
      view.error = error && error.message ? error.message : bridge.t('app.chatKbListError');
      renderBrowser();
    }
  }

  function openBrowser() {
    view.mode = 'browser';
    view.error = '';
    view.busy = false;
    view.loading = true;
    view.showHidden = false;
    view.browse = null;
    view.draft = '';
    view.draftDirty = false;
    renderBrowser();
    void loadDirectory('', true);
  }

  function savePickedFolder(path, name) {
    const result = upsertKnowledgeBase(view.kbs, { id: newId(), path, name });
    if (!result) return null;
    if (!persistList(result.list)) {
      view.error = bridge.t('app.chatKbStoreFailed');
      return null;
    }
    view.kbs = result.list;
    updateBadge();
    return result.kb;
  }

  async function confirmFolder() {
    if (view.busy || view.loading || !view.browse) return;
    view.busy = true;
    view.error = '';
    renderBrowser();
    try {
      const data = await apiPost('/api/kb/retrieve', { path: view.browse.path });
      if (!data || !Number.isFinite(data.files) || data.files <= 0) {
        throw new Error(bridge.t('app.chatKbEmptyFolder'));
      }
      const kb = savePickedFolder(data.path || view.browse.path, data.name);
      if (!kb) throw new Error(view.error || bridge.t('app.chatKbStoreFailed'));
      const bindCurrent = view.bindMode;
      closeModal(true);
      if (bindCurrent) bridge.bindConversation(kb);
      else bridge.startConversation(kb);
    } catch (error) {
      view.busy = false;
      view.error = error && error.message ? error.message : bridge.t('app.chatKbConnectFailed');
      renderBrowser();
    }
  }

  function useKnowledgeBase(kb) {
    const bindCurrent = view.bindMode;
    closeModal(true);
    if (bindCurrent) bridge.bindConversation(kb);
    else bridge.startConversation(kb);
  }

  function removeKnowledgeBase(id) {
    const next = view.kbs.filter((item) => item.id !== id);
    if (!persistList(next)) {
      view.error = bridge.t('app.chatKbStoreFailed');
      renderList();
      return;
    }
    view.kbs = next;
    view.error = '';
    updateBadge();
    renderList();
    bridge.showToast(bridge.t('app.chatKbRemoved'));
  }

  function ensureModal() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.id = 'chat-kb-modal-overlay';
    overlay.className = 'chat-kb-modal-overlay';
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="chat-kb-modal" role="dialog" aria-modal="true" aria-labelledby="chat-kb-modal-title"></div>';
    modalCard = overlay.querySelector('.chat-kb-modal');
    document.body.appendChild(overlay);
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) closeModal();
    });
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (view.busy) return;
        if (view.mode === 'browser') {
          view.mode = 'list';
          view.error = '';
          renderList();
        } else {
          closeModal();
        }
        return;
      }
      bridge.trapFocus(event, modalCard);
    });
  }

  function openModal(bindMode) {
    ensureModal();
    view.bindMode = Boolean(bindMode);
    view.mode = 'list';
    view.error = '';
    view.busy = false;
    view.loading = false;
    view.browse = null;
    view.draft = '';
    view.draftDirty = false;
    view.browseSeq += 1;
    if (overlay.hidden) {
      returnFocus = document.activeElement;
      overlay.hidden = false;
      bridge.setModalBackgroundInert(overlay, true);
    }
    renderList();
    const focusTarget =
      modalCard.querySelector('[data-action="browse"]') ||
      modalCard.querySelector('[data-action="use"]') ||
      modalCard.querySelector('[data-action="close"]');
    focusTarget?.focus();
  }

  function closeModal(force) {
    if (!overlay || overlay.hidden) return;
    if (view.busy && !force) return;
    view.browseSeq += 1;
    view.busy = false;
    view.loading = false;
    overlay.hidden = true;
    bridge.setModalBackgroundInert(overlay, false);
    if (returnFocus && document.contains(returnFocus)) {
      try {
        returnFocus.focus();
      } catch {
        // The triggering control may have been replaced by the new conversation.
      }
    }
    returnFocus = null;
  }

  function init(context) {
    if (initialized) return api;
    bridge = context;
    navButton = document.getElementById('chat-kb-nav');
    countBadge = document.getElementById('chat-kb-count');
    contextEl = document.getElementById('chat-kb-context');
    contextNameEl = document.getElementById('chat-kb-context-name');
    view.kbs = loadStoredList();
    updateBadge();
    navButton?.addEventListener('click', () => openModal(false));
    document
      .getElementById('chat-kb-context-change')
      ?.addEventListener('click', () => openModal(true));
    document.getElementById('chat-kb-context-clear')?.addEventListener('click', () => {
      if (bridge.clearConversation) bridge.clearConversation();
    });
    initialized = true;
    syncContext();
    return api;
  }

  const api = { init, sync: syncContext, open: openModal };
  window.HLabsChatKb = {
    init,
    sync: syncContext,
    __test: {
      STORAGE_KEY,
      normalizeKnowledgeBases,
      normalizeBinding,
      upsertKnowledgeBase,
    },
  };
})();
