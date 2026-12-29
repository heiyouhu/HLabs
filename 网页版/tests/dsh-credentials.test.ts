import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readCredentialRef, upsertCredentialRef } from '../src/services/dsh/credentials.js';

/** `$'`, `$&`, and `$`` — the replacement-string patterns String.replace would expand. */
const SECRET = "p$'q$&r" + '$`' + 's';

async function tempHome(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-cred-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function lineWith(text: string, ref: string): string {
  const line = text.split('\n').find((entry) => entry.includes(`${ref}:`));
  assert.ok(line, `${ref} line missing`);
  return line;
}

test("updating a ref does not splice other refs in via $' patterns", async (t) => {
  const home = await tempHome(t);
  const original = [
    'version: 1',
    'refs:',
    '  TARGET: "OLD_TARGET_VALUE"',
    '  OTHER: "OTHER_PLAINTEXT"',
    '',
  ].join('\n');
  await writeFile(path.join(home, '.credentials.yaml'), original, 'utf-8');

  await upsertCredentialRef(home, 'TARGET', SECRET);

  const text = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  const target = lineWith(text, 'TARGET');
  assert.equal(target.includes('OTHER_PLAINTEXT'), false);
  assert.equal(target.includes('OLD_TARGET_VALUE'), false);
  assert.equal(target.includes('version:'), false);
  assert.equal(await readCredentialRef(home, 'TARGET'), SECRET);
  assert.equal(await readCredentialRef(home, 'OTHER'), 'OTHER_PLAINTEXT');
});

test("inserting a ref does not splice the rest of the file in via $' patterns", async (t) => {
  const home = await tempHome(t);
  const original = ['version: 1', 'refs: {}', 'tail: AFTER_MARKER', ''].join('\n');
  await writeFile(path.join(home, '.credentials.yaml'), original, 'utf-8');

  await upsertCredentialRef(home, 'TARGET', SECRET);

  const text = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  const target = lineWith(text, 'TARGET');
  assert.equal(target.includes('AFTER_MARKER'), false);
  assert.equal(target.includes('version:'), false);
  assert.match(text, /tail: AFTER_MARKER/);
  assert.equal(await readCredentialRef(home, 'TARGET'), SECRET);
});

test("a file without a refs block stores $' literally", async (t) => {
  const home = await tempHome(t);
  await writeFile(path.join(home, '.credentials.yaml'), 'version: 1\n', 'utf-8');

  await upsertCredentialRef(home, 'TARGET', SECRET);

  const text = await readFile(path.join(home, '.credentials.yaml'), 'utf-8');
  const target = lineWith(text, 'TARGET');
  assert.equal(target.includes('version:'), false);
  assert.equal(await readCredentialRef(home, 'TARGET'), SECRET);
});
