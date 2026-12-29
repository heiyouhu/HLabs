(function () {
  'use strict';

  function create({
    state,
    list,
    newChatButton,
    togglePin,
    renderPins,
    pageSize,
    invalidateConvIndex,
    switchConv,
    exportConversation,
    deleteConv,
    markDirty,
    persist,
    showToast,
  }) {
    const { t, escapeHtml } = window.HLabsUtils;
    const rows = new Map();
    const groups = new Map();
    let loadMoreControl;
    let requestVersion = 0;
    let loadingMore = false;

    function groupConversationsByDate(convs) {
      const now = new Date();
      const dayStart = (daysAgo) =>
        new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
      const todayStart = dayStart(0);
      const yesterdayStart = dayStart(1);
      const weekStart = dayStart(6);
      const today = [],
        yesterday = [],
        last7Days = [],
        earlier = [];
      for (const c of convs) {
        const ts = c.updatedAt || c.createdAt || 0;
        if (ts >= todayStart) today.push(c);
        else if (ts >= yesterdayStart) yesterday.push(c);
        else if (ts >= weekStart) last7Days.push(c);
        else earlier.push(c);
      }
      return [
        { key: 'app.today', items: today },
        { key: 'app.yesterday', items: yesterday },
        { key: 'app.last7Days', items: last7Days },
        { key: 'app.earlier', items: earlier },
      ];
    }

    function renderHistoryStatus() {
      if (state.historyLoading && !loadingMore) {
        list.innerHTML =
          '<div class="history-loading" role="status" aria-live="polite" style="padding:16px;color:var(--text-muted);font-size:13px">' +
          t('app.historyLoading') +
          '</div>';
        return true;
      }
      if (state.historyError) {
        const msg = escapeHtml(state.historyError);
        list.innerHTML =
          '<div class="history-error" role="alert" style="padding:12px"><div style="color:var(--text-muted);font-size:13px;margin-bottom:8px">' +
          msg +
          '</div><button type="button" class="history-retry-btn" style="padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);cursor:pointer;font-size:12px">' +
          t('app.retryShort') +
          '</button></div>';
        const btn = list.querySelector('.history-retry-btn');
        if (btn) btn.addEventListener('click', () => void refreshHistory());
        return true;
      }
      return false;
    }

    function createHistoryRow(id) {
      const el = document.createElement('div');
      el.className = 'history-item';
      el.dataset.id = id;
      // Not role=button: the rename/export/delete controls are real buttons.
      // A button row wrapping them is nested interactive content.
      el.tabIndex = 0;
      el.addEventListener('keydown', (event) => {
        if (event.target === el && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          switchConv(id);
        }
      });
      el.addEventListener('click', (event) => {
        const origin = event.target instanceof Element ? event.target : event.target?.parentElement;
        if (origin?.closest('button, input, a')) return;
        switchConv(id);
      });
      el.innerHTML = `
        <span class="history-title"></span>
        <span class="history-actions">
          <button class="history-action-btn pin-btn" title="置顶" aria-label="置顶">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M15 3l6 6-3 1-5 5-1 4-7-7 4-1 5-5zM8 16l-6 6"/>
            </svg>
          </button>
          <button class="history-action-btn rename-btn" title="${t('app.rename')}" aria-label="${t('app.rename')}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
          </button>
          <button class="history-action-btn export-btn" title="${t('app.exportMarkdown')}" aria-label="${t('app.exportMarkdown')}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
          </button>
          <button class="history-action-btn danger delete-btn" title="${t('app.delete')}" aria-label="${t('app.delete')}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
            </svg>
          </button>
        </span>`;
      const titleSpan = el.querySelector('.history-title');
      titleSpan.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        startRename(row.conv, titleSpan);
      });
      el.querySelector('.pin-btn')?.addEventListener('click', () => togglePin(row.conv));
      el.querySelector('.rename-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        startRename(row.conv, titleSpan);
      });
      el.querySelector('.export-btn').addEventListener('click', async (e) => {
        e.stopPropagation();
        const conv = row.conv;
        // The sidebar header is a summary; the full transcript lives in the
        // store. Using the header here would export an empty file.
        const full =
          conv.messages && conv.messages.length
            ? conv
            : await window.HLabsStorage.getConversation(id).catch(() => null);
        exportConversation(full || conv);
      });
      el.querySelector('.delete-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        deleteConv(id);
      });
      const row = { el, titleSpan, conv: null, title: null };
      return row;
    }

    function createLoadMoreControl() {
      const moreWrap = document.createElement('div');
      moreWrap.className = 'history-load-more-wrap';
      moreWrap.style.cssText = 'padding:10px 8px;display:flex;justify-content:center';
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'history-load-more-btn';
      moreBtn.style.cssText =
        'padding:6px 14px;border:1px solid var(--border);border-radius:999px;background:var(--bg-surface);cursor:pointer;font-size:12px;color:var(--text-muted)';
      moreBtn.addEventListener('click', () => void loadMoreHistory());
      moreWrap.appendChild(moreBtn);
      const hint = document.createElement('div');
      hint.style.cssText =
        'font-size:11px;color:var(--text-muted);text-align:center;margin-top:6px';
      moreWrap.appendChild(hint);
      return { moreWrap, moreBtn, hint };
    }

    function renderHistory() {
      renderPins?.();
      const focused = document.activeElement;
      const focusedRow = list.contains(focused) ? focused.closest('.history-item') : null;
      if (renderHistoryStatus()) {
        rows.clear();
        groups.clear();
        loadMoreControl = undefined;
        return;
      }

      const status = list.firstElementChild;
      if (status?.matches('.history-loading, .history-error')) status.remove();

      const activeGroups = new Set();
      const activeRows = new Set();
      let groupPosition = list.firstElementChild;
      for (const { key, items } of groupConversationsByDate(state.conversations)) {
        if (!items.length) continue;
        activeGroups.add(key);
        let group = groups.get(key);
        if (!group) {
          group = document.createElement('div');
          group.className = 'history-group';
          const label = document.createElement('div');
          label.className = 'history-group-date';
          label.textContent = t(key);
          group.appendChild(label);
          groups.set(key, group);
        }
        if (group !== groupPosition) list.insertBefore(group, groupPosition);
        groupPosition = group.nextElementSibling;
        let rowPosition = group.firstElementChild.nextElementSibling;

        for (const conv of items) {
          activeRows.add(conv.id);
          let row = rows.get(conv.id);
          if (!row) {
            row = createHistoryRow(conv.id);
            rows.set(conv.id, row);
          }
          row.conv = conv;
          const pin = row.el.querySelector('.pin-btn');
          if (pin) {
            const pinned = state.pinnedChats?.some((item) => item.id === conv.id);
            pin.title = pinned ? t('ui.unpin') : t('ui.pin');
            pin.setAttribute('aria-label', pin.title);
            pin.setAttribute('aria-pressed', String(!!pinned));
          }
          if (row.title !== conv.title) {
            row.title = conv.title;
            row.titleSpan.textContent = conv.title;
            row.el.setAttribute('aria-label', t('app.openConv', { title: conv.title }));
          }
          row.el.classList.toggle('active', conv.id === state.activeId);
          if (row.el !== rowPosition) group.insertBefore(row.el, rowPosition);
          rowPosition = row.el.nextElementSibling;
        }
      }
      for (const [id, row] of rows) {
        if (activeRows.has(id)) continue;
        row.el.remove();
        rows.delete(id);
      }
      for (const [key, group] of groups) {
        if (activeGroups.has(key)) continue;
        group.remove();
        groups.delete(key);
      }

      if (state.historyHasMore) {
        loadMoreControl ??= createLoadMoreControl();
        const { moreWrap, moreBtn, hint } = loadMoreControl;
        moreBtn.textContent = loadingMore ? t('app.loading') : t('app.loadMore');
        moreBtn.disabled = loadingMore;
        hint.textContent = state.historyTotalHint || '';
        hint.hidden = !state.historyTotalHint;
        if (list.lastElementChild !== moreWrap) list.appendChild(moreWrap);
      } else {
        loadMoreControl?.moreWrap.remove();
      }

      if (focusedRow && document.activeElement !== focused) {
        if (list.contains(focused)) focused.focus();
        else if (!list.contains(focusedRow)) newChatButton?.focus();
      }
    }

    function readPage(projectId, offset) {
      const storage = window.HLabsStorage;
      const listPage = storage.listConversationHeaders || storage.listConversations;
      return listPage.call(storage, projectId, pageSize, offset);
    }

    async function countConversations(projectId) {
      try {
        return await window.HLabsStorage.countConversations?.(projectId);
      } catch {
        return null;
      }
    }

    function updatePagination(n, total, hasFullPage) {
      state.historyHasMore = hasFullPage && (total == null || n < total);
      state.historyTotalHint =
        total != null && n < total ? t('app.historyLoadedOf', { n, total }) : null;
    }

    async function refreshHistory() {
      if (!window.HLabsStorage) return;
      const version = ++requestVersion;
      const projectId = state.activeProjectId || null;
      const isCurrent = () =>
        version === requestVersion && projectId === (state.activeProjectId || null);
      loadingMore = false;
      state.historyError = null;
      state.historyLoading = true;
      renderHistory();
      try {
        const [headers, total] = await Promise.all([
          readPage(projectId, 0),
          countConversations(projectId),
        ]);
        if (!isCurrent()) return;

        // Preserve the live conversation objects held by pending saves and streams.
        const liveById = new Map(state.conversations.map((conv) => [conv.id, conv]));
        state.conversations = headers.map((header) => {
          const existing = liveById.get(header.id);
          return Array.isArray(existing?.messages) ? existing : header;
        });
        invalidateConvIndex();
        updatePagination(headers.length, total, headers.length === pageSize);
      } catch (e) {
        if (!isCurrent()) return;
        state.historyError = e?.message || t('app.historyLoadFailed');
        console.warn('refreshHistory failed', e);
      }
      state.historyLoading = false;
      renderHistory();
    }

    async function loadMoreHistory() {
      if (state.historyLoading || !state.historyHasMore || !window.HLabsStorage) return;
      const version = ++requestVersion;
      const projectId = state.activeProjectId || null;
      const isCurrent = () =>
        version === requestVersion && projectId === (state.activeProjectId || null);
      const offset = state.conversations.length;
      state.historyLoading = true;
      loadingMore = true;
      renderHistory();
      try {
        const [more, total] = await Promise.all([
          readPage(projectId, offset),
          countConversations(projectId),
        ]);
        if (!isCurrent()) return;
        const existing = new Set(state.conversations.map((c) => c.id));
        state.conversations.push(...more.filter((c) => !existing.has(c.id)));
        state.conversations.sort(
          (a, b) => Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt)
        );
        invalidateConvIndex();
        updatePagination(state.conversations.length, total, more.length === pageSize);
      } catch (e) {
        if (!isCurrent()) return;
        showToast(e?.message || t('app.loadMoreFailed'));
        console.warn('loadMoreHistory failed', e);
      }
      state.historyLoading = false;
      loadingMore = false;
      renderHistory();
    }

    function startRename(c, titleSpan) {
      if (!titleSpan.isConnected) return;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'history-rename-input';
      input.value = c.title;
      input.style.margin = '0';
      input.style.padding = '4px 8px';
      input.style.fontSize = '13px';
      titleSpan.replaceWith(input);
      input.focus();
      input.select();
      let cancelled = false;
      let settled = false;
      // 侧栏条目是轻量 header（没有 messages/rev）：把它当全量记录写回，会用一行
      // 标题覆盖整段对话。改名因此落在读回来的全量记录上；读不到就一个字节都不写。
      const finishRename = async () => {
        // Enter 走 blur()，blur 事件会再触发一次：只让第一次生效。
        if (cancelled || settled) return;
        settled = true;
        const newTitle = input.value.trim() || c.title;
        let full = null;
        try {
          full = await window.HLabsStorage.getConversation(c.id);
        } catch (e) {
          console.warn('rename: getConversation failed, title not saved', e);
        }
        const idx = state.conversations.findIndex((item) => item.id === c.id);
        if (full && idx >= 0) {
          // 内存里已是全量记录时就地改标题：流式中的那个对象仍被 doSend 持有，
          // 用刚读到的快照替换它会丢掉正在生成的回答和尚未落盘的编辑。
          const target = Array.isArray(state.conversations[idx].messages)
            ? state.conversations[idx]
            : full;
          if (target === full) {
            state.conversations[idx] = full;
            invalidateConvIndex();
          }
          target.title = newTitle;
          markDirty(target);
          persist();
        }
        input.replaceWith(titleSpan);
        renderHistory();
      };
      input.addEventListener('blur', finishRename);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          input.blur();
        }
        if (ev.key === 'Escape') {
          ev.preventDefault();
          cancelled = true;
          input.replaceWith(titleSpan);
          titleSpan.closest('.history-item')?.focus();
        }
      });
    }

    return { renderHistory, refreshHistory, loadMoreHistory };
  }

  window.HLabsHistoryList = { create };
})();
