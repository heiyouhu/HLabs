import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { isServerOrigin, isTrustedSender } from '../electron/ipc';
import { needsServerNavigation } from '../electron/server-navigation';

const SERVER = 'http://127.0.0.1:3001';

function invoke(sender: WebContents, frameUrl: string | null): IpcMainInvokeEvent {
  return {
    sender,
    senderFrame: frameUrl === null ? null : { url: frameUrl },
  } as unknown as IpcMainInvokeEvent;
}

function windowWith(contents: WebContents, destroyed = false): BrowserWindow {
  return { webContents: contents, isDestroyed: () => destroyed } as unknown as BrowserWindow;
}

/**
 * The shell used to accept any loopback host as "local", so a window navigated
 * to a port it does not serve kept the preload bridge — quit, restart, and
 * `setPreferredPort`, which is enough to make the shell load that page again on
 * every launch. These cases pin the origin rule that replaces it.
 */
test('the page the embedded server serves is trusted, port and all', () => {
  assert.equal(isServerOrigin(`${SERVER}/`, SERVER), true);
  assert.equal(
    isServerOrigin(`${SERVER}/conversation/7?x=1#y`, SERVER),
    true,
    'a path, query or fragment is not an origin change'
  );
});

test('another loopback port is not the app origin', () => {
  assert.equal(
    isServerOrigin('http://127.0.0.1:3002/', SERVER),
    false,
    'one port over is a different page, a different IndexedDB partition, and not ours'
  );
  assert.equal(isServerOrigin('http://localhost:9999/', SERVER), false);
  assert.equal(
    isServerOrigin('http://127.0.0.1:30010/', SERVER),
    false,
    'a port that merely starts with ours is still another port'
  );
  assert.equal(
    isServerOrigin('http://localhost:3001/', SERVER),
    false,
    'localhost and 127.0.0.1 are different origins'
  );
});

test('a host that only looks like ours is refused', () => {
  assert.equal(
    isServerOrigin('http://127.0.0.1.evil.com:3001/', SERVER),
    false,
    'a prefix check on the hostname would accept this'
  );
  assert.equal(
    isServerOrigin('http://127.0.0.1:3001@evil.com/', SERVER),
    false,
    'a substring check on the URL would accept this'
  );
});

test('only http from the server is accepted', () => {
  assert.equal(
    isServerOrigin('https://127.0.0.1:3001/', SERVER),
    false,
    'a different scheme is a different origin'
  );
  assert.equal(isServerOrigin('file:///Users/x/index.html', SERVER), false);
  assert.equal(isServerOrigin('file:///', SERVER), false);
  assert.equal(isServerOrigin('about:blank', SERVER), false);
  assert.equal(isServerOrigin('chrome-error://chromewebdata/', SERVER), false);
  assert.equal(isServerOrigin('javascript:alert(1)', SERVER), false);
  assert.equal(isServerOrigin('data:text/html,<script>1</script>', SERVER), false);
});

test('an unusable URL is refused rather than waved through', () => {
  assert.equal(isServerOrigin('', SERVER), false, 'getURL() before the first load');
  assert.equal(isServerOrigin('not a url', SERVER), false);
  assert.equal(isServerOrigin(`${SERVER}/`, ''), false, 'no usable server origin to compare with');
  assert.equal(isServerOrigin(`${SERVER}/`, 'not a url'), false);
  assert.equal(isServerOrigin(`${SERVER}/`, 'file:///Users/x/index.html'), false);
});

test('only the shell window, on the server origin, is a trusted sender', () => {
  const contents = { id: 1 } as unknown as WebContents;
  const win = windowWith(contents);
  assert.equal(isTrustedSender(invoke(contents, `${SERVER}/`), win, SERVER), true);

  const other = { id: 2 } as unknown as WebContents;
  assert.equal(
    isTrustedSender(invoke(other, `${SERVER}/`), win, SERVER),
    false,
    'another window (or a stale sender) is not this window'
  );
  assert.equal(
    isTrustedSender(invoke(contents, 'http://127.0.0.1:3002/'), win, SERVER),
    false,
    'this window, navigated off the server origin'
  );
  assert.equal(
    isTrustedSender(invoke(contents, null), win, SERVER),
    false,
    'a frame we cannot identify'
  );
  assert.equal(
    isTrustedSender(invoke(contents, `${SERVER}/`), null, SERVER),
    false,
    'no window: the handlers outlive it (bootstrap registers them first)'
  );
  assert.equal(
    isTrustedSender(invoke(contents, `${SERVER}/`), windowWith(contents, true), SERVER),
    false,
    'a destroyed window'
  );
});

/**
 * `will-navigate` allows exactly the complement of `needsServerNavigation`, and
 * both read the same rule — a second, drifting definition of "the app origin" is
 * how this hole appeared in the first place.
 */
test('the trust rule and the navigation rule agree', () => {
  for (const url of [
    `${SERVER}/`,
    'http://127.0.0.1:3002/',
    'http://localhost:3001/',
    'https://127.0.0.1:3001/',
    'about:blank',
    '',
  ]) {
    assert.equal(isServerOrigin(url, SERVER), !needsServerNavigation(url, SERVER), url);
  }
});
