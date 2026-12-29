import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const source = await readFile(new URL('../public/js/history-list.js', import.meta.url), 'utf8');
const conversation = (id: string) => ({ id, title: id, updatedAt: Date.now() });
type Conversation = ReturnType<typeof conversation>;

function fixture() {
  const { window } = new JSDOM('<button id="new"></button><div id="list"></div>', {
    runScripts: 'outside-only',
  });
  const list = window.document.querySelector<HTMLElement>('#list')!;
  const state = {
    activeProjectId: 'project-a',
    conversations: [conversation('one')],
    activeId: 'one',
    historyLoading: false,
    historyError: null,
    historyHasMore: false,
    historyTotalHint: null,
  };
  const requests: {
    project: string;
    offset: number;
    resolve: (rows: Conversation[]) => void;
  }[] = [];
  const opened: string[] = [];
  Object.assign(window, {
    HLabsUtils: { t: (value: string) => value, escapeHtml: (value: string) => value },
    HLabsStorage: {
      listConversationHeaders: (project: string, _limit: number, offset: number) =>
        new Promise<Conversation[]>((resolve) => requests.push({ project, offset, resolve })),
    },
  });
  window.eval(source);
  const ui = window.HLabsHistoryList.create({
    state,
    list,
    newChatButton: window.document.querySelector('#new'),
    pageSize: 1,
    invalidateConvIndex: () => {},
    switchConv: (id: string) => opened.push(id),
    deleteConv: () => {},
  }) as {
    renderHistory: () => void;
    refreshHistory: () => Promise<void>;
    loadMoreHistory: () => Promise<void>;
  };
  return { window, list, state, requests, ui, opened };
}

test('history preserves row identity and the keyboard focus on an ordinary update', (t) => {
  const { window, list, state, ui } = fixture();
  t.after(() => window.close());
  ui.renderHistory();
  const row = list.querySelector<HTMLElement>('.history-item')!;
  row.focus();
  state.conversations[0] = { ...state.conversations[0], title: 'Rename <literal>' };
  state.activeId = 'another';
  ui.renderHistory();

  assert.equal(list.querySelector('.history-item'), row);
  assert.equal(row.querySelector('.history-title')?.textContent, 'Rename <literal>');
  assert.equal(row.classList.contains('active'), false);
  assert.equal(window.document.activeElement, row);
});

test('a pending history page cannot leak rows or loading state into another project', async (t) => {
  const { window, list, state, requests, ui } = fixture();
  t.after(() => window.close());
  state.historyHasMore = true;
  const older = ui.loadMoreHistory();
  assert.equal(requests[0].project, 'project-a');
  assert.equal(requests[0].offset, 1);
  assert.ok(list.querySelector('.history-item[data-id="one"]'));

  state.activeProjectId = 'project-b';
  const newer = ui.refreshHistory();
  assert.equal(requests[1].project, 'project-b');
  requests[1].resolve([conversation('project-b-first')]);
  await newer;
  requests[0].resolve([conversation('project-a-old')]);
  await older;

  assert.equal(state.historyLoading, false);
  assert.deepEqual(
    Array.from(state.conversations, (row) => row.id),
    ['project-b-first']
  );
  assert.equal(list.querySelector('.history-item')?.getAttribute('data-id'), 'project-b-first');
});

test('a history row opens on click and its action buttons are labeled', (t) => {
  const { window, list, ui, opened } = fixture();
  t.after(() => window.close());
  ui.renderHistory();
  const row = list.querySelector<HTMLElement>('.history-item')!;
  assert.equal(row.getAttribute('role'), null);
  assert.equal(row.querySelector('[role="button"]'), null);
  row.click();
  assert.deepEqual(opened, ['one']);
  row.querySelector<HTMLButtonElement>('.delete-btn')!.click();
  assert.deepEqual(opened, ['one']);
  assert.equal(row.querySelector('.rename-btn')?.getAttribute('aria-label'), 'app.rename');
  assert.equal(row.querySelector('.export-btn')?.getAttribute('aria-label'), 'app.exportMarkdown');
  assert.equal(row.querySelector('.delete-btn')?.getAttribute('aria-label'), 'app.delete');
});
