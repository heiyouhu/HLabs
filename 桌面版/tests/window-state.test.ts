import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clampBounds,
  DEFAULT_WINDOW_BOUNDS,
  loadWindowState,
  parseWindowState,
  saveWindowState,
} from '../electron/window-state';

test('parseWindowState falls back to defaults on garbage and clamps sizes', () => {
  assert.deepEqual(parseWindowState('{oops'), { ...DEFAULT_WINDOW_BOUNDS });
  assert.deepEqual(parseWindowState('42'), { ...DEFAULT_WINDOW_BOUNDS });
  const tiny = parseWindowState(JSON.stringify({ width: 10, height: -5 }));
  assert.equal(tiny.width, 640);
  assert.equal(tiny.height, 480);
  const positioned = parseWindowState(
    JSON.stringify({ width: 1000, height: 700, x: 40, y: 60, maximized: true })
  );
  assert.deepEqual(positioned, { width: 1000, height: 700, x: 40, y: 60, maximized: true });
});

test('clampBounds drops off-screen coordinates but keeps the size', () => {
  const workAreas = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  const onScreen = clampBounds({ x: 100, y: 100, width: 1000, height: 700 }, workAreas);
  assert.equal(onScreen.x, 100);
  const offScreen = clampBounds({ x: 5000, y: 5000, width: 1000, height: 700 }, workAreas);
  assert.equal(offScreen.x, undefined);
  assert.equal(offScreen.y, undefined);
  assert.equal(offScreen.width, 1000);
  assert.equal(offScreen.height, 700);
  // A second display keeps a window that only fits there.
  const dual = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 },
  ];
  const second = clampBounds({ x: 2000, y: 100, width: 800, height: 600 }, dual);
  assert.equal(second.x, 2000);
  const maximized = clampBounds(
    { x: 5000, y: 5000, width: 1000, height: 700, maximized: true },
    workAreas
  );
  assert.equal(maximized.maximized, true);
  assert.equal(maximized.x, undefined);
});

test('loadWindowState/saveWindowState round-trip through a temp file', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-window-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'nested', 'window-state.json');
  assert.deepEqual(loadWindowState(file), { ...DEFAULT_WINDOW_BOUNDS });
  saveWindowState(file, { width: 1111, height: 777, x: 12, y: 34, maximized: false });
  assert.deepEqual(loadWindowState(file), { width: 1111, height: 777, x: 12, y: 34 });
  await writeFile(file, 'broken', 'utf-8');
  assert.deepEqual(loadWindowState(file), { ...DEFAULT_WINDOW_BOUNDS });
});
