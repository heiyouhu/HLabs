import assert from 'node:assert/strict';
import test from 'node:test';
import { needsServerNavigation } from '../electron/server-navigation';

/**
 * A restart can land on another port, and the window would then stay on the
 * origin of the server that was just stopped — a page whose every request fails.
 * These cases pin the rule the shell applies before re-navigating.
 */
test('the window is re-navigated when the server moved to another origin', () => {
  assert.equal(
    needsServerNavigation('http://127.0.0.1:3001/', 'http://127.0.0.1:54321'),
    true,
    'a fallback port is a different origin'
  );
  assert.equal(
    needsServerNavigation('http://127.0.0.1:3001/', 'http://127.0.0.1:3002'),
    true,
    'one port over is still a different IndexedDB partition'
  );
  assert.equal(
    needsServerNavigation('http://localhost:3001/', 'http://127.0.0.1:3001'),
    true,
    'localhost and 127.0.0.1 are different origins'
  );
});

test('a same-origin restart leaves the page alone', () => {
  assert.equal(needsServerNavigation('http://127.0.0.1:3001/', 'http://127.0.0.1:3001'), false);
  assert.equal(
    needsServerNavigation('http://127.0.0.1:3001/conversation/7', 'http://127.0.0.1:3001'),
    false,
    'a path difference is not an origin change'
  );
});

test('a window that is not on the app origin yet is navigated', () => {
  assert.equal(needsServerNavigation('', 'http://127.0.0.1:3001'), true, 'getURL() before load');
  assert.equal(needsServerNavigation('about:blank', 'http://127.0.0.1:3001'), true);
  assert.equal(
    needsServerNavigation('chrome-error://chromewebdata/', 'http://127.0.0.1:3001'),
    true,
    'a Chromium error page is exactly the state this recovery exists for'
  );
});

test('an unusable base URL never navigates anywhere', () => {
  assert.equal(needsServerNavigation('http://127.0.0.1:3001/', ''), false);
  assert.equal(needsServerNavigation('http://127.0.0.1:3001/', 'not a url'), false);
});
