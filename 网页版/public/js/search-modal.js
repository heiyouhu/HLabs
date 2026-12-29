(function () {
  'use strict';
  function create({
    state,
    searchTrigger,
    DEFAULT_PROJECT_ID,
    projectLabel,
    renderProjectBar,
    refreshHistory,
    switchConv,
    trapFocus,
    setModalBackgroundInert,
  }) {
    const { t, escapeHtml, escapeAttr, formatTime } = window.HLabsUtils;
    // Search modal
    const searchModal = document.getElementById('search-modal');
    const searchModalInput = document.getElementById('search-modal-input');
    const searchModalResults = document.getElementById('search-modal-results');
    const searchModalClose = document.querySelector('.search-modal-close');

    let searchModalReturnFocus = null;
    let searchDebounce = null;
    let searchSeq = 0;
    let searchScanAbort = null;
    function cancelSearch() {
      clearTimeout(searchDebounce);
      searchSeq++;
      searchScanAbort?.abort();
      searchScanAbort = null;
    }

    function openSearchModal() {
      if (!searchModal) return;
      searchModalReturnFocus = document.activeElement;
      searchModal.style.display = 'flex';
      setModalBackgroundInert(searchModal, true);
      searchModalInput.value = '';
      searchModalInput.focus();
      renderSearchResults('');
    }

    function closeSearchModal() {
      if (!searchModal) return;
      cancelSearch();
      searchModal.style.display = 'none';
      setModalBackgroundInert(searchModal, false);
      // Return focus where the user left it; without this, closing drops focus
      // to <body> and the next Tab restarts from the top of the page.
      if (searchModalReturnFocus && document.contains(searchModalReturnFocus)) {
        searchModalReturnFocus.focus();
      }
      searchModalReturnFocus = null;
    }

    function messageText(m) {
      if (!m) return '';
      return typeof m.content === 'string' ? m.content : '';
    }
    function snippetAround(text, q) {
      const lower = text.toLowerCase();
      const i = lower.indexOf(q);
      if (i < 0) return text.replace(/\n/g, ' ').trim().slice(0, 60);
      const start = Math.max(0, i - 20);
      return (start > 0 ? '…' : '') + text.slice(start, start + 80).replace(/\n/g, ' ');
    }
    /**
     * Query parsing lives in /js/search-query.js so its edge cases (empty
     * `folder:`, unterminated quotes, a second directive) are unit-tested.
     */
    const searchQuery = window.HLabsSearchQuery || {
      parse: (raw) => ({ term: String(raw || '').trim(), folderTerm: '' }),
      folderMatches: () => true,
    };

    /** Conversations whose folder matches the `folder:` term (empty = all). */
    function projectScopeIds(folderTerm) {
      if (!folderTerm) return null;
      const ids = state.projects
        .filter((project) => searchQuery.folderMatches(projectLabel(project), folderTerm))
        .map((project) => project.id);
      // An unknown folder must return nothing rather than silently searching
      // everything — a filter that quietly does nothing is worse than no filter.
      return ids.length ? new Set(ids) : new Set(['__no_such_folder__']);
    }

    /**
     * Cross-conversation search: titles from the loaded headers, message bodies
     * from the storage-side index (`searchMessages`).
     *
     * The old implementation scanned only the conversations already in memory and
     * then pulled up to 20 full records to look inside — so anything past the
     * first page, and anything beyond those 20, was invisible. The index makes
     * the whole corpus searchable without reading image payloads.
     */
    function renderSearchResults(query) {
      if (!searchModalResults) return;
      const { term, folderTerm } = searchQuery.parse(query);
      const q = term.toLowerCase();
      const scope = projectScopeIds(folderTerm);
      const seq = ++searchSeq;

      const inScope = (conversation) =>
        !scope || scope.has(conversation.projectId || DEFAULT_PROJECT_ID);

      // Titles come from the loaded headers (instant); message bodies arrive from
      // the storage index below.
      const folders = new Map(state.projects.map((p) => [p.id, p]));
      const titleHits = state.conversations
        .filter(inScope)
        .filter((c) => (q ? (c.title || '').toLowerCase().includes(q) : true))
        .map((c) => ({
          c,
          titleHit: Boolean(q),
          contentHit: '',
          updated: c.updatedAt || c.createdAt || 0,
        }));

      const renderList = (list, searching) => {
        if (list.length === 0) {
          searchModalResults.innerHTML = `<div class="search-empty">${
            searching ? t('app.noSearchResults') : t('app.searchHistoryHint')
          }</div>`;
          return;
        }
        searchModalResults.innerHTML = list
          .map(({ c, contentHit }) => {
            const preview = contentHit
              ? snippetAround(contentHit, q)
              : messageText((c.messages || [])[0])
                  .replace(/\n/g, ' ')
                  .trim()
                  .slice(0, 60);
            const time = c.updatedAt || c.createdAt ? formatTime(c.updatedAt || c.createdAt) : '';
            const isActive = c.id === state.activeId;
            const projectId = c.projectId || DEFAULT_PROJECT_ID;
            const folder = folders.get(projectId);
            const folderBadge =
              state.projects.length > 1 && folder
                ? `<span class="search-result-folder">${escapeHtml(projectLabel(folder))}</span>`
                : '';
            return `<div class="search-result-item${isActive ? ' active' : ''}" data-id="${escapeAttr(c.id)}" data-project="${escapeAttr(projectId)}" role="button" tabindex="0" aria-label="${window.HLabsUtils.t('app.openConv', { title: escapeAttr(c.title) })}">
		          <div class="search-result-icon">
		            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
		            </svg>
		          </div>
		          <div class="search-result-info">
		            <div class="search-result-title">${escapeHtml(c.title)}${folderBadge}</div>
		            <div class="search-result-preview">${escapeHtml(preview)}</div>
		          </div>
		          <div class="search-result-time">${time}</div>
		        </div>`;
          })
          .join('');
      };

      if (!q) {
        // No term: list recent conversations. `state.conversations` only holds
        // the folder currently open in the sidebar, so a `folder:` scope has to
        // ask storage — otherwise `folder:其它` would always look empty.
        if (scope && scope.size === 1) {
          window.HLabsStorage.listConversationHeaders([...scope][0], 20, 0)
            .then((headers) => {
              if (seq !== searchSeq) return;
              renderList(
                headers.map((c) => ({
                  c,
                  titleHit: false,
                  contentHit: '',
                  updated: c.updatedAt || c.createdAt || 0,
                })),
                false
              );
            })
            .catch(() => {
              /* leave the previous list in place; the term path still works */
            });
          return;
        }
        const recent = state.conversations
          .slice()
          .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
          .slice(0, 20)
          .map((c) => ({
            c,
            titleHit: false,
            contentHit: '',
            updated: c.updatedAt || c.createdAt || 0,
          }));
        renderList(recent, false);
        return;
      }

      // Message-body hits arrive asynchronously from the index.
      const byId = new Map(titleHits.map((hit) => [hit.c.id, hit]));
      renderList([...byId.values()], true);
      if (!window.HLabsStorage?.searchMessages) return;

      const projectId = scope && scope.size === 1 ? [...scope][0] : null;
      searchScanAbort = typeof AbortController === 'function' ? new AbortController() : null;
      window.HLabsStorage.searchMessages(q, {
        projectId,
        limit: 40,
        perConversation: 2,
        signal: searchScanAbort?.signal,
      })
        .then((matches) => {
          if (seq !== searchSeq) return;
          const headers = new Map(state.conversations.map((c) => [c.id, c]));
          for (const match of matches) {
            const header = headers.get(match.conversationId) ||
              // Not on the loaded page (another folder, or past the history page
              // size): the index row carries enough to render it, and handleRoute
              // loads the full record by id when it is opened.
              {
                id: match.conversationId,
                projectId: match.projectId,
                title: match.title || t('store.newConversationTitle'),
                updatedAt: match.updatedAt,
              };
            if (!inScope(header)) continue;
            const existing = byId.get(match.conversationId);
            const hitText = match.hits?.[0]?.text || '';
            if (existing) {
              if (!existing.contentHit) existing.contentHit = hitText;
              continue;
            }
            const entry = {
              c: header,
              titleHit: false,
              contentHit: hitText,
              updated: match.updatedAt || header.updatedAt || 0,
            };
            byId.set(match.conversationId, entry);
          }
          renderList([...byId.values()], true);
        })
        .catch((err) => {
          if (seq !== searchSeq) return;
          console.warn('message search failed', err);
        });
    }

    /**
     * Open a search hit, switching folders first when the hit lives elsewhere.
     *
     * Without the switch the user lands in a conversation the (folder-filtered)
     * sidebar does not list, and the next "new chat" would go to the wrong
     * folder — the hit would look like it came from nowhere.
     */
    async function openSearchHit(id, projectId) {
      if (id) {
        if (projectId && projectId !== state.activeProjectId) {
          state.activeProjectId = projectId;
          await window.HLabsStorage.setSetting('activeProjectId', projectId).catch(() => {});
          if (state.activeProjectId !== projectId) return;
          renderProjectBar();
          await refreshHistory();
        }
        switchConv(id);
      }
      closeSearchModal();
    }

    if (!searchModalResults._delegated) {
      searchModalResults._delegated = true;
      searchModalResults.addEventListener('click', (e) => {
        const el = e.target.closest('.search-result-item');
        if (!el?.dataset.id) return;
        void openSearchHit(el.dataset.id, el.dataset.project);
      });
      searchModalResults.addEventListener('keydown', (e) => {
        const items = [...searchModalResults.querySelectorAll('.search-result-item')];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const dir = e.key === 'ArrowDown' ? 1 : -1;
          const next =
            idx === -1
              ? dir > 0
                ? 0
                : items.length - 1
              : (idx + dir + items.length) % items.length;
          items[next].focus();
        } else if ((e.key === 'Enter' || e.key === ' ') && idx !== -1) {
          e.preventDefault();
          void openSearchHit(items[idx].dataset.id, items[idx].dataset.project);
        }
      });
    }

    // Ctrl+K / Cmd+K → open search modal
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        openSearchModal();
      }
    });

    // Search trigger → open modal
    searchTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      openSearchModal();
    });

    // Modal input → real-time filter
    searchModalInput.addEventListener('input', () => {
      cancelSearch();
      searchDebounce = setTimeout(() => renderSearchResults(searchModalInput.value), 150);
    });

    // Close: X button
    searchModalClose.addEventListener('click', closeSearchModal);

    // Close: overlay click
    searchModal.addEventListener('click', (e) => {
      if (e.target === searchModal) closeSearchModal();
    });

    // Close: Escape — listens on the overlay, not just the input, so it also
    // works when focus has moved to the close button or a result row.
    searchModal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeSearchModal();
      }
    });

    // Contain Tab inside the dialog while it is open (role="dialog" aria-modal
    // promises this; without it Tab escapes into the still-visible page).
    searchModal.addEventListener('keydown', (e) => {
      if (searchModal.style.display === 'none') return;
      trapFocus(e, searchModal);
    });
  }
  window.HLabsSearchModal = { create };
})();
