import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowsCodeMicrophone,
  classifyNavigation,
  externalHttpUrl,
  isPermissionAllowed,
  WindowRecoveryBudget,
} from '../electron/navigation-policy';

const BASE = 'http://127.0.0.1:43210';

test('navigation allows only the current server origin and externalizes http(s)', () => {
  assert.equal(classifyNavigation(`${BASE}/chat/1`, BASE), 'allow');
  assert.equal(classifyNavigation('http://127.0.0.1:3001/', BASE), 'open-external');
  assert.equal(classifyNavigation('https://example.com/docs', BASE), 'open-external');
  assert.equal(classifyNavigation('HTTP://EXAMPLE.COM/docs', BASE), 'open-external');
});

test('file, data, javascript and malformed URLs are blocked, never opened externally', () => {
  for (const url of [
    'file:///etc/passwd',
    'data:text/html,hello',
    'javascript:alert(1)',
    'mailto:test@example.com',
    'about:blank',
    'not a url',
    '',
  ]) {
    assert.equal(classifyNavigation(url, BASE), 'block', url);
    assert.equal(externalHttpUrl(url), null, url);
  }
});

test('permissions are limited to the shell origin and minimal permissions', () => {
  assert.equal(isPermissionAllowed('clipboard-read', `${BASE}/`, BASE), true);
  assert.equal(isPermissionAllowed('fullscreen', `${BASE}/chat`, BASE), true);
  assert.equal(
    isPermissionAllowed('clipboard-read', 'http://localhost:43210/', BASE),
    false,
    'localhost and 127.0.0.1 are different origins'
  );
  assert.equal(isPermissionAllowed('clipboard-read', 'http://127.0.0.1:3001/', BASE), false);
  assert.equal(isPermissionAllowed('camera', `${BASE}/`, BASE), false);
  assert.equal(isPermissionAllowed('geolocation', `${BASE}/`, BASE), false);
  assert.equal(isPermissionAllowed('notifications', `${BASE}/`, BASE), false);
});

test('WindowRecoveryBudget bounds crash loops over a sliding window', () => {
  let now = 1_000;
  const budget = new WindowRecoveryBudget(2, 10_000, () => now);
  assert.equal(budget.allow(), true);
  assert.equal(budget.allow(), true);
  assert.equal(budget.allow(), false);
  now += 10_001;
  assert.equal(budget.allow(), true);
});

test('only the trusted Code main frame may request the microphone', () => {
  const url = BASE + '/harness/';
  const frame = { isMainFrame: true, requestingUrl: url, securityOrigin: BASE };
  assert.equal(allowsCodeMicrophone(url, BASE, frame, ['audio'], BASE), true);
  for (const kinds of [[], ['unknown'], ['video'], ['audio', 'video']]) {
    assert.equal(allowsCodeMicrophone(url, BASE, frame, kinds), false);
  }
  assert.equal(allowsCodeMicrophone(BASE + '/', BASE, frame, ['audio']), false);
  assert.equal(allowsCodeMicrophone(url, BASE, { ...frame, isMainFrame: false }, ['audio']), false);
  const other = 'http://127.0.0.1:43211';
  assert.equal(allowsCodeMicrophone(url, BASE, frame, ['audio'], other), false);
  assert.equal(
    allowsCodeMicrophone(url, BASE, { ...frame, securityOrigin: other }, ['audio']),
    false
  );
  assert.equal(
    allowsCodeMicrophone(url, BASE, { ...frame, requestingUrl: other }, ['audio']),
    false
  );
});
