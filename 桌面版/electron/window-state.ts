import { readFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_BOUNDS: WindowBounds = { width: 1280, height: 840 };

const MIN_WIDTH = 640;
const MIN_HEIGHT = 480;
const MAX_SPAN = 20_000;
/** A restored window must show at least this many px on some display. */
const MIN_VISIBLE = 64;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

export function parseWindowState(text: string): WindowBounds {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WINDOW_BOUNDS };
  const record = raw as Record<string, unknown>;
  const bounds: WindowBounds = {
    width: clampInt(record.width, MIN_WIDTH, MAX_SPAN, DEFAULT_WINDOW_BOUNDS.width),
    height: clampInt(record.height, MIN_HEIGHT, MAX_SPAN, DEFAULT_WINDOW_BOUNDS.height),
  };
  if (typeof record.x === 'number' && typeof record.y === 'number') {
    bounds.x = clampInt(record.x, -MAX_SPAN, MAX_SPAN, 0);
    bounds.y = clampInt(record.y, -MAX_SPAN, MAX_SPAN, 0);
  }
  if (record.maximized === true) bounds.maximized = true;
  return bounds;
}

function intersects(bounds: WindowBounds, area: DisplayWorkArea): boolean {
  const x = bounds.x ?? 0;
  const y = bounds.y ?? 0;
  const overlapX = Math.min(x + bounds.width, area.x + area.width) - Math.max(x, area.x);
  const overlapY = Math.min(y + bounds.height, area.y + area.height) - Math.max(y, area.y);
  return overlapX >= MIN_VISIBLE && overlapY >= MIN_VISIBLE;
}

/**
 * Keep a saved position only when the window would still be reachable on a
 * currently connected display (monitor unplugged, resolution changed).
 */
export function clampBounds(bounds: WindowBounds, workAreas: DisplayWorkArea[]): WindowBounds {
  const maximized = bounds.maximized ? { maximized: true } : {};
  if (bounds.x === undefined || bounds.y === undefined) {
    return { width: bounds.width, height: bounds.height, ...maximized };
  }
  if (workAreas.length > 0 && !workAreas.some((area) => intersects(bounds, area))) {
    const { width, height } = bounds;
    return { width, height, ...maximized };
  }
  return { ...bounds };
}

export function loadWindowState(file: string): WindowBounds {
  try {
    return parseWindowState(readFileSync(file, 'utf-8'));
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
}

export function saveWindowState(file: string, bounds: WindowBounds): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(bounds, null, 2)}\n`, 'utf-8');
    renameSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Losing window geometry must never break the app.
    }
  }
}

export interface WindowStateTracker {
  /** Persist the current geometry immediately (called during quit). */
  save: () => void;
  /** Stop listening and persist once more. */
  dispose: () => void;
}

/**
 * Persist size/position (debounced) and expose an explicit `save()` for the
 * quit path — `app.exit()` skips window close events, so before-quit must be
 * able to capture the geometry directly.
 */
export function createWindowStateTracker(
  win: BrowserWindow,
  file: string,
  getWorkAreas: () => DisplayWorkArea[]
): WindowStateTracker {
  let timer: NodeJS.Timeout | null = null;

  const capture = (): WindowBounds => {
    const normal = win.getNormalBounds();
    const workAreas = getWorkAreas();
    const bounds = clampBounds(
      {
        x: normal.x,
        y: normal.y,
        width: normal.width,
        height: normal.height,
      },
      workAreas
    );
    return { ...bounds, maximized: win.isMaximized() };
  };

  const save = (): void => {
    if (win.isDestroyed()) return;
    saveWindowState(file, capture());
  };

  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      save();
    }, 500);
    timer.unref?.();
  };

  const onClose = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    save();
  };

  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('close', onClose);

  return {
    save,
    dispose: () => {
      win.removeListener('resize', schedule);
      win.removeListener('move', schedule);
      win.removeListener('close', onClose);
      if (timer) clearTimeout(timer);
    },
  };
}
