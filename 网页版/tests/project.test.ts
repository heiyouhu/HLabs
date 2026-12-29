import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// public/js/project.js is a node-free browser global (window.HLabsProject); load
// it into a vm sandbox like the other public/ frontend files.
const sourceUrl = new URL('../public/js/project.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');

interface ProjectApi {
  MAX_PROJECT_NAME_CHARS: number;
  MAX_PROJECT_INSTRUCTIONS_CHARS: number;
  MAX_PROJECT_DOCS: number;
  cleanName(value: unknown): string;
  cleanInstructions(value: unknown): string;
  cleanDocIds(value: unknown): string[];

  normalizeDraft(draft: unknown): { name: string; instructions: string; kbDocIds: string[] };

  instructionsFor(project: unknown): string;
  hasContext(project: unknown): boolean;
}

function load(): ProjectApi {
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  new vm.Script(source, { filename: sourceUrl.href }).runInContext(context);
  return (context as { HLabsProject: ProjectApi }).HLabsProject;
}

const project = load();

test('cleanName collapses whitespace, trims, and clamps', () => {
  assert.equal(project.cleanName('  我的   项目  '), '我的 项目');
  assert.equal(project.cleanName(undefined), '');
  assert.equal(project.cleanName(42), '');
  assert.equal(project.cleanName('x'.repeat(200)).length, project.MAX_PROJECT_NAME_CHARS);
});

test('cleanInstructions trims, keeps internal newlines, and clamps', () => {
  assert.equal(
    project.cleanInstructions('  你是助手。\n\n回答要短。  '),
    '你是助手。\n\n回答要短。'
  );
  assert.equal(project.cleanInstructions(null), '');
  assert.equal(
    project.cleanInstructions('y'.repeat(20_000)).length,
    project.MAX_PROJECT_INSTRUCTIONS_CHARS
  );
});

// The vm sandbox is a separate realm, so its arrays/objects have a different
// prototype than this file's literals and strict deepEqual would reject them on
// identity alone. Spread the results back into this realm before asserting.
const list = (value: unknown) => [...project.cleanDocIds(value)];
test('cleanDocIds drops empties and duplicates while preserving order', () => {
  assert.deepEqual(list(['b', 'a', 'b', '', '  ', 'c']), ['b', 'a', 'c']);
  assert.deepEqual(list(undefined), []);
  assert.deepEqual(list(['a', 7, null, 'b']), ['a', 'b']);
  assert.equal(list(Array.from({ length: 200 }, (_, i) => `d${i}`)).length, 50);
});

test('normalizeDraft produces a storage-ready record from hostile input', () => {
  const draft = (value: unknown) => {
    const out = project.normalizeDraft(value);
    return { name: out.name, instructions: out.instructions, kbDocIds: [...out.kbDocIds] };
  };
  assert.deepEqual(draft({ name: '  A  B ', instructions: ' hi ', kbDocIds: ['x', 'x'] }), {
    name: 'A B',
    instructions: 'hi',
    kbDocIds: ['x'],
  });
  assert.deepEqual(draft(undefined), { name: '', instructions: '', kbDocIds: [] });
});

test('instructionsFor only returns real instructions', () => {
  assert.equal(project.instructionsFor({ instructions: '  be brief  ' }), 'be brief');
  assert.equal(project.instructionsFor({ instructions: '   ' }), '');
  assert.equal(project.instructionsFor(null), '');
});

test('hasContext reports whether a project carries standing context', () => {
  assert.equal(project.hasContext({ instructions: 'x' }), true);
  assert.equal(project.hasContext({ kbDocIds: ['d1'] }), false);
  assert.equal(project.hasContext({ instructions: '  ', kbDocIds: [] }), false);
  assert.equal(project.hasContext(undefined), false);
});
