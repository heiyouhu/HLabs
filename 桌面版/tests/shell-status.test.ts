import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * `public/shell-status.js` is the desktop shell's status surface: the Electron
 * window is served the web app's `public/` directory, so the file lives there
 * while the behaviour under test is the shell's.
 *
 * This package has no DOM (the Electron main process does not need one) and
 * jsdom is not a dependency, so the handful of APIs the module touches is stubbed
 * below. Read synchronously because these tests run as CommonJS, where top-level
 * await is not available.
 */
const SOURCE = readFileSync(
  path.resolve(__dirname, '..', '..', '网页版', 'public', 'shell-status.js'),
  'utf-8'
);

interface FakeElement {
  tagName: string;
  id: string;
  textContent: string;
  disabled: boolean;
  parentNode: FakeElement | null;
  readonly children: FakeElement[];
  readonly style: { cssText: string; display: string };
  readonly attributes: Record<string, string>;
  readonly listeners: Record<string, Array<() => void>>;
  appendChild(child: FakeElement): FakeElement;
  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: () => void): void;
  querySelector(selector: string): FakeElement | null;
  click(): void;
  readonly firstChild: FakeElement | null;
}

function createElement(tagName: string): FakeElement {
  const el: FakeElement = {
    tagName,
    id: '',
    textContent: '',
    disabled: false,
    parentNode: null,
    children: [],
    style: { cssText: '', display: '' },
    attributes: {},
    listeners: {},
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
      const index = ref ? el.children.indexOf(ref) : -1;
      if (index < 0) el.children.push(child);
      else el.children.splice(index, 0, child);
      return child;
    },
    setAttribute(name, value) {
      el.attributes[name] = String(value);
    },
    getAttribute(name) {
      return name in el.attributes ? el.attributes[name] : null;
    },
    addEventListener(type, listener) {
      (el.listeners[type] = el.listeners[type] ?? []).push(listener);
    },
    // Only `#id` selectors are used by the module under test.
    querySelector(selector) {
      const id = selector.startsWith('#') ? selector.slice(1) : '';
      const queue = [...el.children];
      while (queue.length > 0) {
        const node = queue.shift() as FakeElement;
        if (id && node.id === id) return node;
        queue.push(...node.children);
      }
      return null;
    },
    click() {
      for (const listener of el.listeners.click ?? []) listener();
    },
    get firstChild() {
      return el.children[0] ?? null;
    },
  };
  return el;
}

interface Harness {
  overlay: () => FakeElement | null;
  buttons: () => FakeElement[];
  emitState: (status: unknown) => void;
  /** URLs passed to location.replace(), in order. */
  navigations: string[];
  /** How many times the page reloaded the origin it was already on. */
  reloads: () => number;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Run the module against a stubbed preload surface. `i18n` stands in for
 * `window.HLabsUtils.t`, which public/js/i18n.js installs on the real page.
 * `window.HLabsI18N` is the dictionary only — it is stubbed here with a poisoned
 * `t` so reading it (the bug this file pins) cannot pass unnoticed.
 */
function run(
  shell: Record<string, unknown> | undefined,
  options: { port?: string; i18n?: (key: string) => string } = {}
): Harness {
  const body = createElement('body');
  const navigations: string[] = [];
  let reloadCount = 0;
  const location = {
    port: options.port ?? '3001',
    replace: (url: string): void => {
      navigations.push(url);
    },
    reload: (): void => {
      reloadCount += 1;
    },
  };
  const listeners: Array<(status: unknown) => void> = [];
  const window: Record<string, unknown> = { HLabsI18N: { t: () => 'WRONG-HOOK' } };
  if (options.i18n) window.HLabsUtils = { t: options.i18n };
  if (shell) {
    window.hlabsDesktop = {
      ...shell,
      onState: (callback: (status: unknown) => void) => {
        listeners.push(callback);
        return () => undefined;
      },
      getInfo:
        shell.getInfo ?? (() => Promise.resolve({ portChanged: false, preferredPort: 3001 })),
    };
  }
  const document = { body, createElement };
  // The module is an IIFE over `window` / `document` / `location`; this gives it
  // exactly those globals without an eval of the test realm's own scope.
  new Function('window', 'document', 'location', SOURCE)(window, document, location);

  const all = (predicate: (node: FakeElement) => boolean): FakeElement[] => {
    const found: FakeElement[] = [];
    const queue = [...body.children];
    while (queue.length > 0) {
      const node = queue.shift() as FakeElement;
      if (predicate(node)) found.push(node);
      queue.push(...node.children);
    }
    return found;
  };

  return {
    overlay: () => body.querySelector('#hlabs-shell-overlay'),
    buttons: () => all((node) => node.tagName === 'button'),
    emitState: (status) => {
      for (const listener of listeners) listener(status);
    },
    navigations,
    reloads: () => reloadCount,
  };
}

test('labels come from the real i18n hook (window.HLabsUtils.t)', () => {
  const { overlay, emitState } = run(
    { getState: () => Promise.resolve({ state: 'starting' }) },
    { i18n: (key) => (key === 'shell.serverDownTitle' ? 'Local server stopped' : key) }
  );

  emitState({ state: 'error', error: 'boom' });
  const title = overlay()?.querySelector('#hlabs-shell-title');
  assert.equal(title?.textContent, 'Local server stopped');
});

test('falls back to the built-in label when no i18n hook is loaded', () => {
  const { overlay, emitState } = run({ getState: () => Promise.resolve({ state: 'ready' }) });

  emitState({ state: 'error' });
  const title = overlay()?.querySelector('#hlabs-shell-title');
  assert.equal(title?.textContent, '本地服务已停止');
});

test('a ready server on a fallback port needs no intervention or navigation', async () => {
  const harness = run(
    {
      getState: () => Promise.resolve({ state: 'ready', portChanged: true }),
      getInfo: () => Promise.resolve({ portChanged: true, preferredPort: 3001 }),
    },
    { port: '54321' }
  );
  await tick();
  assert.equal(harness.overlay(), null);
  assert.deepEqual(harness.navigations, []);
  assert.equal(harness.reloads(), 0);
});

test('a delayed startup snapshot must not hide a newer terminal error', async () => {
  const harness = run({
    getState: () => Promise.resolve({ state: 'ready' }),
    getInfo: () => Promise.resolve({ portChanged: true, preferredPort: 3001 }),
  });
  harness.emitState({ state: 'error', error: 'server stopped' });
  await tick();
  assert.equal(harness.overlay()?.style.display, 'flex');
  assert.match(
    harness.overlay()?.querySelector('#hlabs-shell-body')?.textContent ?? '',
    /server stopped/
  );
  harness.emitState({ state: 'ready', portChanged: true });
  assert.equal(harness.overlay()?.style.display, 'none');
});
