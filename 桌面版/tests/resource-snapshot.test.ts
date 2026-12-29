import test from 'node:test';
import assert from 'node:assert/strict';
import { processTree } from '../electron/resource-snapshot';

test('snapshot includes only descendants and strips absolute executable paths', () => {
  const rows = processTree(
    [
      '  56 55 300 2.2 /private/path/Jarvis Helper',
      '  55 50 100 1.0 /opt/node',
      '  51 1 500 0.0 /other/HLabs',
      'malformed',
      '  50 1 200 3.0 /Applications/HLabs',
    ].join('\n'),
    50
  );
  assert.deepEqual(
    rows.map((r) => r.pid),
    [56, 50, 55]
  );
  assert.equal(rows[0]?.name, 'Jarvis Helper');
  assert.equal(rows[0]?.cpu, 2.2);
});
