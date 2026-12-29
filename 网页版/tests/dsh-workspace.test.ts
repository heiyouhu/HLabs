import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { seedDshSettings } from '../src/services/dsh/workspace.js';

test('seedDshSettings creates settings.yaml with mode 0600', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-dsh-settings-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  await seedDshSettings(home, path.join(home, 'missing-ambient'), false);

  const mode = (await stat(path.join(home, 'settings.yaml'))).mode & 0o777;
  assert.equal(mode, 0o600);
});
