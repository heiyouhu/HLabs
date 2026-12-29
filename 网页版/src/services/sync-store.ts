/**
 * Shared, file-backed store that lets the web app and the desktop app read and
 * write the same Chat dataset (conversations, projects, settings/provider
 * credentials, memories, knowledge-base text).
 *
 * The frontend remains IndexedDB-first: each client pushes its local changes
 * (`updatedAt` cursor + delete tombstones) and pulls server changes since its
 * last revision. Server-side merge is per-record last-write-wins using the
 * client `updatedAt` timestamps, with tombstones so deletions propagate.
 *
 * Persistence is one JSON file per data home, written atomically (tmp+rename,
 * mode 0600) before a push is acknowledged, with a bounded background retry
 * when the write fails. The scale target is a single local user, so whole-file
 * rewrites are acceptable. Two processes (the web app and the desktop app
 * pointed at the same `HLABS_DATA_HOME`) each hold a full snapshot, so a plain
 * whole-file rewrite by whichever writes last erases every record the other one
 * holds. `flush` therefore checks the file it is about to replace against the
 * bytes it last saw, merges a foreign write instead of overwriting it (see
 * `mergeForeignWrite`), and runs both under a lock that makes the check and the
 * rename one critical section (see `acquireFlushLock`). Unchanged tables reuse
 * their last serialized JSON fragment so a small push does not re-serialize
 * every record in the dataset (see `buildPayloadJson`). Sharing a home across
 * two running instances is still not recommended — the merge is per-record
 * last-write-wins, so a genuine concurrent edit of the same row still resolves
 * to one side — but it no longer silently drops the other side's records.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { config, localMacHome, legacyHome } from '../config.js';
import { log } from '../utils/logger.js';

export const SYNC_TABLES = [
  'projects',
  'conversations',
  'conversationHeaders',
  'settings',
  'memories',
  'kbDocs',
  'kbChunks',
] as const;
export type SyncTable = (typeof SYNC_TABLES)[number];

const TABLE_SET = new Set<string>(SYNC_TABLES);

/**
 * Device-local setting keys that must never round-trip through the store.
 *
 * `modelSettings` / `webSearch` carry provider and Tavily credentials. The client
 * already excludes them from its push (SYNC_SETTING_SKIP in public/storage.js),
 * but the server is the component shared across app versions, so it enforces the
 * same rule: an older or modified client must not be able to write plaintext API
 * keys into the synced dataset. Credentials are per-device by design.
 */
export const SYNC_SETTING_SKIP = new Set([
  'activeProjectId',
  // Per-device token counters: see the matching entry in public/storage.js.
  'usageStats',
  'customPrices',
  'activeConversationId',
  'legacyMigrationCompleted',
  'modelSettings',
  'webSearch',
]);

/**
 * On-disk schema version. Kept at 1 deliberately: every file layout addition
 * (`writer`, and the unchanged `records` / `tombstones` / `journal` maps) is
 * additive, so older builds keep reading and writing this file. Bumping it
 * would make older builds refuse the file (`loadFailed`) and brick sync for
 * mixed-version homes.
 */
const STORE_FILE_VERSION = 1;
const MAX_LOG_ENTRIES = 5_000;
const MAX_CHANGES_BYTES = 25 * 1024 * 1024;
/**
 * Real entry budget, enforced while the buckets are walked. The top-level key
 * count is only a cheap pre-filter: the shape a hostile payload actually takes
 * is one table carrying 50 000 entries, which the key count cannot see.
 */
const MAX_PUSH_ENTRIES = 50_000;

/**
 * Upper bound on how far into the future a client timestamp may point. Records
 * are ordered by raw wall clock, so a single record stamped a year ahead wins
 * every LWW comparison for a year and permanently suppresses honest edits of
 * the same row. Five minutes absorbs real NTP drift between a phone and a
 * laptop without letting a broken clock own the dataset.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * How long a tombstone stays authoritative.
 *
 * Reclaiming one is a trade-off, not a free win: after this window the id is
 * gone from BOTH the snapshot and the diff, so a client that has been offline
 * for longer keeps whatever copy it holds — nothing will tell it the row was
 * deleted, and editing that ghost copy re-creates the row for everyone (its
 * `updatedAt` is newer than the tombstone that used to block it). Thirty days is
 * chosen as far beyond any realistic offline window; the alternative is an
 * unbounded tombstone map that ships inside every full snapshot. Clients prune
 * their own tombstones only at import, so this map is the long-lived copy.
 *
 * Policy and clock-skew guard:
 * - Expiry is purely age-based (`at < now - TOMBSTONE_TTL_MS`), never a count
 *   cap: evicting live tombstones under load would drop recent deletions and
 *   resurrect them on every peer that had not seen the delete yet.
 * - Tombstones (and records) are never allowed to carry timestamps further than
 *   `now + MAX_CLOCK_SKEW_MS`, whether they arrive via `push`, `load` or a
 *   foreign file merge. Without that clamp a far-future tombstone would stay
 *   above `now - TOMBSTONE_TTL_MS` for years — an immortal tombstone — and a
 *   far-future record would suppress honest edits for just as long.
 * - Tombstones are reclaimed on `push()` (the store's mutation path, matching
 *   the existing contract); the journal is left intact for deletes still inside
 *   it and capped at `MAX_LOG_ENTRIES`.
 */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Retry schedule after a failed flush. Bounded: after the last delay the store
 * simply stays dirty and the next push (or the shutdown flush) tries again —
 * a permanently broken disk must not spin the event loop forever.
 */
const FLUSH_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;
const MAX_FLUSH_RETRIES = FLUSH_RETRY_DELAYS_MS.length;

/** Why entries in a push did not become (or stay) part of the dataset. */
export interface SyncRejections {
  /** Lost LWW against a newer record. */
  stale: number;
  /** Blocked by a tombstone at or after the incoming timestamp. */
  tombstoned: number;
  /** No usable id, or the entry was not an object at all. */
  malformed: number;
  /** Device-local / credential-bearing key refused by SYNC_SETTING_SKIP. */
  blocked: number;
  /** A table this server build does not know (a newer client). */
  unsupported: number;
  /** The whole payload was refused (too big, too many entries, not an object). */
  dropped: number;
}

/**
 * One refused entry, named well enough for the client to act on it.
 *
 * The counts alone are not actionable: a client that only learns "one entry was
 * stale" has to keep the whole batch in flight, and a single permanently
 * refused entry then pins its push cursor forever (the batch grows until it
 * exceeds every size limit and sync dies). With the entry identified, the
 * client can quarantine exactly that row and move on.
 */
export interface SyncRejectedEntry {
  /** The table as the client named it — may be one this build does not know. */
  table: string;
  id: string;
  at: number;
  reason: keyof SyncRejections;
}

/**
 * Cap on how many refused entries one response names. The client only needs
 * enough to quarantine the offending rows; a pathological payload must not turn
 * the response into a second copy of itself.
 */
export const MAX_REJECTED_ENTRIES = 200;

/** Record one refused entry, up to the cap (see MAX_REJECTED_ENTRIES). */
function recordRejection(
  entries: SyncRejectedEntry[],
  table: string,
  id: string,
  at: number,
  reason: keyof SyncRejections
): void {
  if (entries.length >= MAX_REJECTED_ENTRIES) return;
  entries.push({ table, id, at: Number.isFinite(at) ? at : 0, reason });
}

interface StoredRecord {
  at: number;
  data: Record<string, unknown>;
}

export interface SyncPut {
  id: string;
  at: number;
  data: Record<string, unknown>;
}

export interface SyncDelete {
  id: string;
  at: number;
}

export interface SyncChanges {
  puts: SyncPut[];
  deletes: SyncDelete[];
}

export interface SyncPullResult {
  rev: number;
  /** True when the journal could not cover `since` and a full snapshot is sent. */
  full: boolean;
  tables: Partial<Record<SyncTable, SyncChanges>>;
}

export interface SyncPushResult {
  rev: number;
  puts: number;
  deletes: number;
  /** Counts of entries that did NOT land, by reason. Additive/optional for old clients. */
  rejected: SyncRejections;
  /**
   * The refused entries themselves (up to MAX_REJECTED_ENTRIES), so the client
   * can quarantine them instead of re-sending the batch forever. Additive: an
   * old client ignores the field, an old server omits it.
   */
  rejectedEntries: SyncRejectedEntry[];
  /** False when the merge happened in memory but could not be written to disk yet. */
  persisted: boolean;
}

interface JournalEntry {
  rev: number;
  table: SyncTable;
  id: string;
  deleted: boolean;
}

interface StoreFile {
  version: number;
  rev: number;
  journal: JournalEntry[];
  records: Record<string, Record<string, StoredRecord>>;
  tombstones: Record<string, Record<string, number>>;
  /**
   * Which process wrote these bytes, and when. Only read back when a foreign
   * write is detected, so the log can name the other side of the collision;
   * absent in files written by older builds. Purely additive: an older reader
   * ignores it, and `version` stays the same.
   */
  writer?: { pid: number; at: number };
}

/** `{mtimeMs,size,ino}` of a file as this process last saw it. */
interface FileStamp {
  mtimeMs: number;
  size: number;
  /** Inode number: a tmp+rename replacement always gets a fresh inode. */
  ino: number;
}

function sameFileStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

/** Bound a timestamp read from disk or a foreign file into the legal window. */
function clampStoredTime(value: unknown, maxAt: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, maxAt) : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Byte-identical payload check for a same-timestamp re-push. Serialization is
 * key-order stable here because both sides store the object exactly as JSON
 * parsed it, but a false "different" only costs a redundant journal entry —
 * never data loss — so a plain stringify comparison is the right trade-off.
 */
function samePayload(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function recordIdOf(table: SyncTable, data: Record<string, unknown>): string {
  // settings rows are keyed by `key`; every other table has `id`.
  const raw = table === 'settings' ? data.key : data.id;
  return typeof raw === 'string' ? raw : '';
}

function recordAtOf(table: SyncTable, data: Record<string, unknown>, fallback: number): number {
  const raw = table === 'settings' ? data.updatedAt : (data.updatedAt ?? data.createdAt);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Copy `data` and pull `updatedAt` / `createdAt` back to `at` when a client
 * clock stamped them past the clamped record time. The caller's object is left
 * alone — that is the payload they match against `rejectedEntries`.
 */
function clampPayloadClocks(data: Record<string, unknown>, at: number): Record<string, unknown> {
  const copy = { ...data };
  if (Number(copy.updatedAt) > at) copy.updatedAt = at;
  if (Number(copy.createdAt) > at) copy.createdAt = at;
  return copy;
}

/**
 * How long a flush lock that does not name a positive integer pid is spared.
 *
 * `open(wx)` creates the file before the pid is written. Breaking that empty
 * file immediately unlinks a lock another process is in the middle of taking.
 * Two seconds is far longer than that write and far shorter than a stuck flush.
 */
export const FLUSH_LOCK_UNIDENTIFIED_GRACE_MS = 2_000;

/**
 * Hard ceiling on how old a lock file's mtime may be even when its recorded pid
 * still resolves to a live process. A flush is synchronous and only writes one
 * tmp file plus one rename; a lock older than five minutes belongs to a wedged
 * holder (or a reused pid) and must not block persistence forever.
 */
export const FLUSH_LOCK_MAX_AGE_MS = 5 * 60_000;

/**
 * Orphaned `sync-store.json.tmp-*` files left behind by a process killed between
 * `writeFileSync` and `renameSync` contain the full dataset and accumulate
 * forever. Only files older than this grace are removed so a live peer's
 * in-flight tmp write (milliseconds long) is never touched.
 */
export const STALE_TMP_MAX_AGE_MS = 10 * 60_000;

/**
 * `kill(pid, 0)` probe: signal 0 tests existence without delivering anything.
 * EPERM means the process is there and this one may not signal it.
 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * A lock with no positive integer pid is removed only once its mtime is older
 * than {@link FLUSH_LOCK_UNIDENTIFIED_GRACE_MS}. Younger than that — and exactly
 * that old — it is left in place. Returns whether the lock is gone.
 */
export function breakUnidentifiedFlushLock(
  nowMs: number,
  stat: () => { mtimeMs: number },
  unlink: () => void
): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = stat().mtimeMs;
  } catch {
    return true;
  }
  if (!(nowMs - mtimeMs > FLUSH_LOCK_UNIDENTIFIED_GRACE_MS)) return false;
  try {
    unlink();
  } catch {
    // Already gone, or raced with the holder.
  }
  return true;
}

/**
 * Unlink a flush lock only when its contents are still exactly `String(pid)`.
 * A failed read means the file is already gone or unreadable — leave it for
 * the stale-lock path instead of deleting a lock we could not identify.
 */
export function releaseFlushLockIfOwned(
  owner: number | string,
  read: () => string,
  unlink: () => void
): void {
  let contents: string;
  try {
    contents = read();
  } catch {
    return;
  }
  if (contents !== String(owner)) return;
  try {
    unlink();
  } catch {
    // Already gone, or the home went unwritable.
  }
}

export class SyncStore {
  private readonly records = new Map<SyncTable, Map<string, StoredRecord>>();
  private readonly tombstones = new Map<SyncTable, Map<string, number>>();
  private journal: JournalEntry[] = [];
  private rev = 0;
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;
  /** Failed-flush retries used so far; reset on every successful write. */
  private flushFailures = 0;
  private readonly file: string;
  /**
   * Exclusive marker held only for the read-check-write window of one `flush()`
   * — see `acquireFlushLock` for why the window has to be closed.
   */
  private readonly lockFile: string;
  /** Exact contents (pid + per-flush nonce) that prove we still own the lock. */
  private lockOwner = '';
  /**
   * The bytes this process last read or wrote at `file`. A different
   * mtime/size at flush time means another process replaced them in between —
   * see `foreignWriteDetected`.
   */
  private fileStamp: FileStamp | null = null;
  /**
   * Set when an existing store file could NOT be read (corrupt JSON, foreign
   * schema version, unreadable). Persisting in that state would replace the
   * user's only copy with an empty store, so writes are refused until the file
   * is dealt with — see `loadFailed`.
   */
  private loadError: string | null = null;
  /**
   * Per-table JSON fragments of the current in-memory maps. A flush still writes
   * one whole file atomically, but a push touching only `conversations` must not
   * re-run `Object.fromEntries` + `JSON.stringify` over large untouched tables
   * such as `kbChunks` or `memories`. Entries are refreshed whenever a table's
   * records or tombstones change; the cache tracks memory, not disk state, so a
   * failed write never makes a cached fragment stale.
   */
  private readonly serializedTables = new Map<SyncTable, { records: string; tombstones: string }>();
  private readonly dirtySerializedTables = new Set<SyncTable>();
  private journalJson: string | null = null;
  private tmpCounter = 0;

  constructor(private readonly dataHome: string) {
    this.file = path.join(dataHome, 'sync-store.json');
    this.lockFile = path.join(dataHome, 'sync-store.lock');
    for (const table of SYNC_TABLES) {
      this.records.set(table, new Map());
      this.tombstones.set(table, new Map());
    }
    this.load();
    this.cleanupStaleTmpFiles();
  }

  /** True when the on-disk store exists but could not be read. */
  get loadFailed(): boolean {
    return this.loadError !== null;
  }

  // A clean process can adopt the other process's committed snapshot and
  // journal verbatim. Never replace a dirty copy waiting for its flush lock.
  refreshFromDisk(): void {
    if (this.dirty || this.loadError || !this.foreignWriteDetected() || !existsSync(this.file))
      return;
    this.load();
  }

  private load(): void {
    const stamp = this.statFile();
    if (!existsSync(this.file)) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf-8');
    } catch (err) {
      // Unreadable (permissions, I/O): do NOT treat as "no data yet".
      this.loadError = `read failed: ${err instanceof Error ? err.message : String(err)}`;
      log.error(
        `[sync] cannot read ${this.file} (${this.loadError}); refusing to overwrite it. ` +
          'Fix or move the file, then restart.'
      );
      return;
    }

    let parsed: Partial<StoreFile> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<StoreFile>;
    } catch (err) {
      this.loadError = `corrupt JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!this.loadError && (!parsed || parsed.version !== STORE_FILE_VERSION)) {
      // A newer/unknown schema belongs to another build — the same rule applies:
      // an empty in-memory store must never be flushed over it.
      this.loadError = `unsupported store version ${JSON.stringify(parsed?.version)} (expected ${STORE_FILE_VERSION})`;
    }

    if (this.loadError) {
      log.error(
        `[sync] ${this.file} could not be loaded (${this.loadError}). ` +
          'The store stays read-only so the existing file is preserved; ' +
          'back it up or remove it, then restart.'
      );
      return;
    }

    this.serializedTables.clear();
    for (const table of SYNC_TABLES) {
      this.records.get(table)!.clear();
      this.tombstones.get(table)!.clear();
    }
    const store = parsed as StoreFile;
    const maxAt = Date.now() + MAX_CLOCK_SKEW_MS;
    // A file can hold a syntactically valid JSON number that overflows to
    // Infinity (`1e400`). Hand-built interpolation used to write that back as
    // bare `Infinity` (invalid JSON) and brick the next load; normalise here
    // and keep rev monotonic with the journal entries that survived.
    const rawRev = Number(store.rev);
    let rev = Number.isFinite(rawRev) && rawRev > 0 ? Math.floor(rawRev) : 0;
    this.journal = (Array.isArray(store.journal) ? store.journal : [])
      .filter((entry) => TABLE_SET.has(String(entry?.table)))
      .map((entry) => {
        const entryRev = Number(entry?.rev);
        const finiteRev = Number.isFinite(entryRev) && entryRev > 0 ? Math.floor(entryRev) : 0;
        if (finiteRev > rev) rev = finiteRev;
        return { ...entry, rev: finiteRev };
      });
    this.rev = rev;
    this.journalJson = null;
    for (const table of SYNC_TABLES) {
      for (const [id, record] of Object.entries(store.records?.[table] ?? {})) {
        if (isPlainObject(record?.data)) {
          const at = clampStoredTime(record.at, maxAt);
          this.records.get(table)!.set(id, { at, data: clampPayloadClocks(record.data, at) });
        }
      }
      for (const [id, atRaw] of Object.entries(store.tombstones?.[table] ?? {})) {
        this.tombstones.get(table)!.set(id, clampStoredTime(atRaw, maxAt));
      }
    }
    log.info(`[sync] store loaded: rev ${this.rev}, ${this.countRecords()} records`);
    // The bytes this snapshot was built from: any other mtime/size at flush
    // time means someone else wrote the file after this process read it.
    this.fileStamp = stamp;
  }

  /** Remove orphaned tmp snapshots from crashed processes, oldest-first safe. */
  private cleanupStaleTmpFiles(): void {
    try {
      const now = Date.now();
      const prefix = `${path.basename(this.file)}.tmp-`;
      for (const name of readdirSync(this.dataHome)) {
        if (!name.startsWith(prefix)) continue;
        const target = path.join(this.dataHome, name);
        try {
          if (now - statSync(target).mtimeMs > STALE_TMP_MAX_AGE_MS) unlinkSync(target);
        } catch {
          // Raced with its owner finishing or another cleanup: leave it alone.
        }
      }
    } catch {
      // dataHome does not exist yet (normal first run) or cannot be listed.
    }
  }

  private countRecords(): number {
    let total = 0;
    for (const table of SYNC_TABLES) total += this.records.get(table)!.size;
    return total;
  }

  private appendJournal(table: SyncTable, id: string, deleted: boolean): void {
    this.rev += 1;
    this.journal.push({ rev: this.rev, table, id, deleted });
    this.journalJson = null;
    if (this.journal.length > MAX_LOG_ENTRIES) {
      this.journal = this.journal.slice(-MAX_LOG_ENTRIES);
    }
  }

  /** Changes after `since`, or a full snapshot when the journal cannot cover it. */
  pull(sinceRaw: number): SyncPullResult {
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    const oldestRev = this.journal.length > 0 ? this.journal[0].rev : this.rev + 1;
    // `since > this.rev` means the client holds a revision this store never
    // issued — the data directory was reset, or the client was synced against a
    // different store. The journal cannot describe a diff from there, so answer
    // with a full snapshot instead of an empty one; an empty diff silently
    // hides every record the server still holds.
    const full = since > this.rev || since < oldestRev - 1;
    const tables: Partial<Record<SyncTable, SyncChanges>> = {};

    const ensure = (table: SyncTable): SyncChanges => {
      tables[table] ??= { puts: [], deletes: [] };
      return tables[table];
    };

    if (full) {
      for (const table of SYNC_TABLES) {
        for (const [id, record] of this.records.get(table)!) {
          // Some v1 snapshots predate the credential filter on push.
          if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) continue;
          ensure(table).puts.push({ id, at: record.at, data: record.data });
        }
        for (const [id, at] of this.tombstones.get(table)!) {
          if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) continue;
          ensure(table).deletes.push({ id, at });
        }
      }
      return { rev: this.rev, full: true, tables };
    }

    const seen = new Set<string>();
    for (const entry of this.journal) {
      if (entry.rev <= since) continue;
      if (entry.table === 'settings' && SYNC_SETTING_SKIP.has(entry.id)) continue;
      const key = `${entry.table}:${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const tombstone = this.tombstones.get(entry.table)!.get(entry.id);
      if (tombstone !== undefined) {
        ensure(entry.table).deletes.push({ id: entry.id, at: tombstone });
      } else {
        const record = this.records.get(entry.table)!.get(entry.id);
        if (record)
          ensure(entry.table).puts.push({ id: entry.id, at: record.at, data: record.data });
      }
    }
    return { rev: this.rev, full: false, tables };
  }

  /**
   * Merge a client push with per-record LWW; returns the new revision.
   *
   * Throws when the on-disk store could not be loaded (`loadFailed`): accepting
   * changes into an empty in-memory store and flushing them would replace the
   * user's file — the only copy — with just this push. Refusing is the only
   * non-destructive answer; the caller surfaces it as a 5xx so clients retry.
   *
   * Options:
   * - `restore: true` marks an explicit user-requested backup restore (via
   *   `SyncStore.push(changes, { restore: true })` or the route's restore flag).
   *   In normal sync a tombstone at or after a put's timestamp always wins so
   *   offline devices cannot resurrect deleted rows. A restore is a deliberate
   *   "bring this row back" action: its puts supersede pre-existing tombstones
   *   (lifting `at`/`updatedAt` above the tombstone so peers do not re-apply the
   *   old delete), while still never overwriting a NEWER live record on the
   *   server (`existing.at > at` still rejects as `stale`) and never relaxing
   *   future-timestamp clamping or `SYNC_SETTING_SKIP`.
   */
  push(rawChanges: unknown, options?: { restore?: boolean }): SyncPushResult {
    if (this.loadError) {
      throw new Error(
        `sync store is read-only: ${this.file} could not be loaded (${this.loadError})`
      );
    }
    const restore = options?.restore === true;
    const now = Date.now();
    this.reclaimTombstones(now);
    const rejected: SyncRejections = {
      stale: 0,
      tombstoned: 0,
      malformed: 0,
      blocked: 0,
      unsupported: 0,
      dropped: 0,
    };
    const rejectedEntries: SyncRejectedEntry[] = [];
    const normalized = this.normalizeChanges(rawChanges, now, rejected, rejectedEntries);
    const maxAt = now + MAX_CLOCK_SKEW_MS;
    let puts = 0;
    let deletes = 0;

    for (const change of normalized.puts) {
      const tableRecords = this.records.get(change.table)!;
      const tableTombstones = this.tombstones.get(change.table)!;
      const existing = tableRecords.get(change.id);
      const tombstone = tableTombstones.get(change.id);
      // Past the skew window: refuse the entry at the client's own timestamp so
      // it can quarantine that row. An id we already store is not written —
      // not even at the clamped time, which would still move `at` forward.
      // A brand-new id is inserted at the clamped time; the rejection stays,
      // and a full pull returns that legal copy.
      if (change.rawAt > maxAt) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.rawAt, 'stale');
        if (existing || tombstone !== undefined) continue;
      }
      let at = change.at;
      if (tombstone !== undefined && tombstone >= change.at) {
        if (!restore) {
          rejected.tombstoned += 1;
          recordRejection(rejectedEntries, change.table, change.id, change.at, 'tombstoned');
          continue;
        }
        const lifted = Math.min(maxAt, Math.max(tombstone + 1, now));
        if (lifted <= tombstone) {
          // The tombstone already sits at the future-skew cap, so the restore
          // cannot lift strictly above it: storing a tie would make delete win
          // on peers holding that tombstone and silently re-delete the row.
          rejected.tombstoned += 1;
          recordRejection(rejectedEntries, change.table, change.id, change.at, 'tombstoned');
          continue;
        }
        at = lifted;
      }
      // Older client copy: last-write-wins drops it (also in restore mode — a
      // restore must not silently clobber a newer edit already on the server).
      if (existing && existing.at > at) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, at, 'stale');
        continue;
      }
      // Identical copy at the same timestamp: not a change. Journaling it would
      // bump the revision, which wakes every other client into a full pull and
      // (before the UI fix) a page reload — a redundant re-push must not do that.
      if (existing && existing.at === at && samePayload(existing.data, change.data)) {
        continue;
      }
      const data = at === change.at ? change.data : { ...change.data, updatedAt: at };
      tableTombstones.delete(change.id);
      tableRecords.set(change.id, { at, data });
      this.dirtySerializedTables.add(change.table);
      this.appendJournal(change.table, change.id, false);
      puts += 1;
    }
    for (const change of normalized.deletes) {
      const tableRecords = this.records.get(change.table)!;
      const tableTombstones = this.tombstones.get(change.table)!;
      const record = tableRecords.get(change.id);
      const existingTombstone = tableTombstones.get(change.id);
      // Same future-timestamp rule as puts. An id we already have must not have
      // its tombstone moved toward the client's raw clock. A brand-new id still
      // gets a tombstone at the clamped time, and is still rejected so the
      // sender stops re-pushing the future value.
      if (change.rawAt > maxAt) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.rawAt, 'stale');
        if (record || existingTombstone !== undefined) continue;
      }
      if (record && record.at > change.at) {
        rejected.stale += 1;
        recordRejection(rejectedEntries, change.table, change.id, change.at, 'stale');
        continue;
      }
      // A timestamp-less delete for an id we do not hold carries no information
      // and its epoch timestamp would lose to every real row anyway.
      if (!record && change.at <= 0 && existingTombstone === undefined) {
        continue;
      }
      // Re-deleting an id that is already gone at an unchanged time is a no-op.
      // Journaling it would bump the revision for an identical state, waking
      // every peer into a pull — the same failure mode the identical-put check
      // above prevents.
      if (!record && existingTombstone !== undefined && existingTombstone >= change.at) {
        continue;
      }
      tableRecords.delete(change.id);
      tableTombstones.set(change.id, Math.max(existingTombstone ?? 0, change.at));
      this.dirtySerializedTables.add(change.table);
      this.appendJournal(change.table, change.id, true);
      deletes += 1;
    }

    if (puts + deletes > 0) {
      this.dirty = true;
      // Persist BEFORE acknowledging: the response asserts the batch is stored.
      // A failed flush leaves `dirty` set and re-arms the retry timer, and is
      // reported as `persisted: false` for the route to surface as a 503.
      const persisted = this.flush();
      log.debug(`[sync] push accepted: +${puts} ~${deletes} (rev ${this.rev})`);
      return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted };
    }
    // Nothing merged — but "nothing new to lose" only holds if earlier pushes
    // are not still sitting unflushed in memory. An identical re-push after a
    // failed flush used to report `persisted: true` here and let the client
    // advance its cursor past data that lived only in RAM.
    if (this.dirty) {
      const persisted = this.flush();
      return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted };
    }
    return { rev: this.rev, puts, deletes, rejected, rejectedEntries, persisted: true };
  }

  private normalizeChanges(
    raw: unknown,
    now: number,
    rejected: SyncRejections,
    rejectedEntries: SyncRejectedEntry[]
  ): {
    puts: (SyncPut & { table: SyncTable; rawAt: number })[];
    deletes: (SyncDelete & { table: SyncTable; rawAt: number })[];
  } {
    const puts: (SyncPut & { table: SyncTable; rawAt: number })[] = [];
    const deletes: (SyncDelete & { table: SyncTable; rawAt: number })[] = [];
    let deleteWithoutAt = 0;
    /** Entries seen so far, for the real MAX_PUSH_ENTRIES budget below. */
    let entryCount = 0;
    // Client clocks drift forward, and a single far-future `at` would win LWW
    // against every honest edit from then on. The stored time is clamped, and
    // so are `updatedAt` / `createdAt` inside the payload. `rawAt` is the
    // client's original time: `push` rejects that entry at `rawAt` (reason
    // `stale`) so the sender can quarantine it, while a brand-new id is still
    // inserted at the clamped time.
    const maxAt = now + MAX_CLOCK_SKEW_MS;
    if (!isPlainObject(raw)) {
      rejected.dropped += 1;
      return { puts, deletes };
    }
    // Cheap early exit: rough size from the top-level key count before doing any
    // real work. `JSON.stringify` below is the accurate check, but this keeps a
    // hostile payload of trivial entries from reaching it.
    if (Object.keys(raw).length > MAX_PUSH_ENTRIES) {
      log.warn(
        `[sync] rejecting push with ${Object.keys(raw).length} top-level entries (cap ${MAX_PUSH_ENTRIES})`
      );
      rejected.dropped += 1;
      return { puts, deletes };
    }
    const serialized = JSON.stringify(raw);
    // Bytes, not UTF-16 code units. The route's Content-Length gate is bytes, so
    // measuring characters let a CJK payload pass here and be refused there —
    // a batch the store accepted that could never actually be delivered.
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_CHANGES_BYTES) {
      log.warn(`[sync] rejecting oversized push (${serializedBytes} bytes)`);
      rejected.dropped += 1;
      return { puts, deletes };
    }
    // Accept both shapes: table-grouped `{ <table>: { puts, deletes } }` and
    // direction-grouped `{ puts: { <table>: [...] }, deletes: { <table>: [...] } }`.
    let tables: Record<string, unknown> = raw;
    const rawPuts = raw.puts;
    const rawDeletes = raw.deletes;
    if (isPlainObject(rawPuts) || isPlainObject(rawDeletes)) {
      const restructured: Record<string, unknown> = {};
      for (const [table, entries] of Object.entries(isPlainObject(rawPuts) ? rawPuts : {})) {
        const bucket = isPlainObject(restructured[table]) ? restructured[table] : {};
        restructured[table] = { ...bucket, puts: entries };
      }
      for (const [table, entries] of Object.entries(isPlainObject(rawDeletes) ? rawDeletes : {})) {
        const bucket = isPlainObject(restructured[table]) ? restructured[table] : {};
        restructured[table] = { ...bucket, deletes: entries };
      }
      tables = restructured;
    }
    for (const [tableRaw, bucket] of Object.entries(tables)) {
      if (!TABLE_SET.has(tableRaw)) {
        // A newer client pushing a table this build does not know. Its data is
        // reported as unsupported rather than silently answered "accepted", and
        // named entry by entry so the client can quarantine it instead of
        // re-sending the same batch forever.
        if (isPlainObject(bucket)) {
          const unsupportedPuts = Array.isArray(bucket.puts) ? bucket.puts : [];
          const unsupportedDeletes = Array.isArray(bucket.deletes) ? bucket.deletes : [];
          rejected.unsupported += unsupportedPuts.length + unsupportedDeletes.length;
          for (const entry of unsupportedPuts) {
            if (!isPlainObject(entry)) continue;
            const id = typeof entry.id === 'string' && entry.id ? entry.id : '';
            if (id) {
              recordRejection(rejectedEntries, tableRaw, id, Number(entry.at) || 0, 'unsupported');
            }
          }
          for (const entry of unsupportedDeletes) {
            const id =
              typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '';
            if (id) {
              recordRejection(
                rejectedEntries,
                tableRaw,
                id,
                isPlainObject(entry) ? Number(entry.at) || 0 : 0,
                'unsupported'
              );
            }
          }
        }
        continue;
      }
      if (!isPlainObject(bucket)) {
        rejected.malformed += 1;
        continue;
      }
      const table = tableRaw as SyncTable;
      const rawPuts = Array.isArray(bucket.puts) ? bucket.puts : [];
      const rawDeletes = Array.isArray(bucket.deletes) ? bucket.deletes : [];
      // The real entry budget (see MAX_PUSH_ENTRIES): bail before the merge
      // loops do any work, and answer with an empty result so a refused payload
      // is never half-merged.
      entryCount += rawPuts.length + rawDeletes.length;
      if (entryCount > MAX_PUSH_ENTRIES) {
        log.warn(`[sync] rejecting push with more than ${MAX_PUSH_ENTRIES} entries`);
        rejected.dropped += 1;
        return { puts: [], deletes: [] };
      }
      for (const entry of rawPuts) {
        if (!isPlainObject(entry)) {
          rejected.malformed += 1;
          continue;
        }
        const data = isPlainObject(entry.data) ? entry.data : entry;
        const id = typeof entry.id === 'string' && entry.id ? entry.id : recordIdOf(table, data);
        if (!id) {
          rejected.malformed += 1;
          continue;
        }
        if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) {
          rejected.blocked += 1;
          recordRejection(rejectedEntries, table, id, Number(entry.at) || 0, 'blocked');
          continue;
        }
        const entryAt = Number(entry.at);
        let rawAt: number;
        if (Number.isFinite(entryAt) && entryAt > 0) {
          rawAt = Math.min(entryAt, Number.MAX_SAFE_INTEGER);
        } else if (!Number.isFinite(entryAt) && entryAt > 0) {
          // Infinity: treat as an out-of-window future stamp so it is clamped
          // and reported (at a finite number) rather than silently applied.
          rawAt = Number.MAX_SAFE_INTEGER;
        } else {
          rawAt = recordAtOf(table, data, now);
        }
        const at = Math.min(rawAt, maxAt);
        puts.push({ table, id, at, rawAt, data: clampPayloadClocks(data, at) });
      }
      for (const entry of rawDeletes) {
        const id =
          typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '';
        if (!id) {
          rejected.malformed += 1;
          continue;
        }
        if (table === 'settings' && SYNC_SETTING_SKIP.has(id)) {
          rejected.blocked += 1;
          recordRejection(
            rejectedEntries,
            table,
            id,
            isPlainObject(entry) ? Number(entry.at) || 0 : 0,
            'blocked'
          );
          continue;
        }
        // A delete MUST carry the time it happened.
        //
        // This used to fall back to `now` — the moment the push ARRIVED. Since
        // applyPush lets a delete win whenever `record.at <= delete.at`, that
        // made every timestamp-less delete beat records edited in between: a
        // device that had been offline (or whose clock lagged) deleted an item
        // at T, edited it on another device at T+1, then pushed at T+2 and
        // silently destroyed the newer edit. Permanently, and with no signal.
        //
        // Epoch is the safe default for a legacy/foreign client that sends a
        // bare id: the delete then loses to any real record. Under-deleting is
        // visible and recoverable; over-deleting is neither.
        const rawAt = isPlainObject(entry) ? Number(entry.at) : NaN;
        if (Number.isFinite(rawAt) && rawAt > 0) {
          deletes.push({ table, id, at: Math.min(rawAt, maxAt), rawAt });
        } else {
          deletes.push({ table, id, at: 0, rawAt: 0 });
          deleteWithoutAt += 1;
        }
      }
    }
    if (deleteWithoutAt > 0) {
      log.warn(
        `[sync] ${deleteWithoutAt} delete(s) arrived without a timestamp and were recorded at the ` +
          'epoch, so they cannot override existing records. The client is older than this server ' +
          '(or modified); its deletions will not propagate until it is updated.'
      );
    }
    return { puts, deletes };
  }

  /**
   * Drop tombstones no client can still need (see TOMBSTONE_TTL_MS). Run from
   * `push`, the store's only mutation path, so memory and the on-disk file stay
   * bounded without a timer of their own. Expired tombstones are removed from
   * the map only — the journal is left alone, so a client pulling by revision
   * still gets the delete it was owed.
   */
  private reclaimTombstones(now: number): void {
    const cutoff = now - TOMBSTONE_TTL_MS;
    let removed = 0;
    for (const table of SYNC_TABLES) {
      const tableTombstones = this.tombstones.get(table)!;
      let tableRemoved = 0;
      for (const [id, at] of tableTombstones) {
        if (at < cutoff) {
          tableTombstones.delete(id);
          tableRemoved += 1;
          removed += 1;
        }
      }
      if (tableRemoved > 0) this.dirtySerializedTables.add(table);
    }
    if (removed > 0) {
      this.dirty = true;
      log.debug(`[sync] reclaimed ${removed} expired tombstone(s)`);
    }
  }

  /**
   * Re-arm the retry timer after a failed write, with a bounded schedule: an
   * unwritable file must not turn into an infinite retry loop, but the batch
   * must not be abandoned either — the next push, or the shutdown flush, picks
   * it up as a last resort.
   */
  private scheduleFlushRetry(): void {
    if (this.flushTimer || this.flushFailures >= MAX_FLUSH_RETRIES) return;
    const delay = FLUSH_RETRY_DELAYS_MS[this.flushFailures];
    this.flushFailures += 1;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, delay);
    this.flushTimer.unref?.();
  }

  /** `{mtimeMs,size,ino}` of a file (store by default), or null when absent. */
  private statFile(target: string = this.file): FileStamp | null {
    try {
      const stat = statSync(target);
      return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
    } catch {
      return null;
    }
  }

  /**
   * True when the file is no longer the one this process last read or wrote.
   *
   * mtime+size+ino is the test: `ino` catches every tmp+rename replacement even
   * when two writes land in the same millisecond with the same byte count. A
   * writer that modifies the file in place without changing size or mtime inside
   * one tick is still narrowed by the flush lock (see `acquireFlushLock`).
   * A file this process never saw (it was created after this store loaded an
   * empty home) and a file that vanished both count too: either way someone else
   * owns those bytes, and replacing them is a decision worth logging.
   */
  private foreignWriteDetected(): boolean {
    if (!this.fileStamp) return existsSync(this.file);
    return !sameFileStamp(this.statFile(), this.fileStamp);
  }

  /**
   * Merge a store file another process wrote into this process's memory, instead
   * of overwriting it.
   *
   * Both processes hold a full in-memory snapshot and rewrite the whole file, so
   * whichever writes last would erase every record the other one holds — the
   * reason a data home must not be shared by two running versions. Merging uses
   * the same per-record last-write-wins rule as `push` (a tombstone at or after
   * the record's timestamp wins, ties included) and journals every entry it
   * takes, so clients that pull by revision receive the merged records instead
   * of an empty diff.
   *
   * Returns false when the file cannot be understood (unreadable, corrupt, or
   * another build's schema). The write is then refused and retried later: bytes
   * this build cannot read are not an empty store, and replacing them would
   * destroy whatever the other process holds.
   */
  private mergeForeignWrite(): boolean {
    const statBefore = this.statFile();
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        // Gone entirely: nothing to merge, and this process's snapshot is the
        // only copy left, so writing it back is the safe answer.
        this.fileStamp = null;
        log.warn(
          `[sync] ${this.file} was removed by another process; writing this process's data back`
        );
        return true;
      }
      log.error(
        `[sync] ${this.file} was changed by another process and cannot be read ` +
          `(${err instanceof Error ? err.message : String(err)}); this process is pid ${process.pid}. ` +
          'Refusing to overwrite it — the merged data stays in memory and the write is retried.'
      );
      return false;
    }
    const statAfter = this.statFile();
    if (!sameFileStamp(statBefore, statAfter)) {
      // Someone replaced or rewrote the file while we were reading it. Merging
      // from an unstable read and then overwriting could clobber their newer
      // write — defer to the retry timer instead.
      log.warn(
        `[sync] ${this.file} changed again while reading; deferring merge rather than risking a clobber`
      );
      return false;
    }
    let parsed: Partial<StoreFile> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<StoreFile>;
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.version !== STORE_FILE_VERSION) {
      log.error(
        `[sync] ${this.file} was changed by another process and cannot be understood ` +
          `(store version ${JSON.stringify(parsed?.version)}, expected ${STORE_FILE_VERSION}); ` +
          `this process is pid ${process.pid}. Refusing to overwrite it.`
      );
      return false;
    }

    const writer = parsed.writer;
    const writerPid = Number(writer?.pid) || 0;
    const writerAt = Number(writer?.at) || 0;
    log.error(
      `[sync] ${this.file} was rewritten by another process ` +
        `(pid ${writerPid || 'unknown'}` +
        `${writerAt ? ` at ${new Date(writerAt).toISOString()}` : ', time unknown'}; ` +
        `this process is pid ${process.pid}). Merging its records instead of overwriting them — ` +
        'run only one version against a data home at a time (see README.md).'
    );

    // A peer rev ahead of ours leaves a hole: every journal entry we hold is at
    // or below a revision that peer already passed, so a client pulling at that
    // rev would not be shown the rows this process already had. Drop the
    // journal, adopt their rev, and append our current rows above it. pull
    // reads the live maps, so recording local state before the merge still
    // describes the merged snapshot. The loop below still journals only the
    // rows it actually takes. Past MAX_LOG_ENTRIES the existing truncation
    // makes pull answer with a full snapshot.
    const peerRevRaw = Number(parsed.rev);
    const peerRev = Number.isFinite(peerRevRaw) && peerRevRaw > 0 ? Math.floor(peerRevRaw) : 0;
    if (peerRev > this.rev) {
      this.journal = [];
      this.journalJson = null;
      this.rev = peerRev;
      for (const table of SYNC_TABLES) {
        for (const id of this.records.get(table)!.keys()) {
          this.appendJournal(table, id, false);
        }
        for (const id of this.tombstones.get(table)!.keys()) {
          this.appendJournal(table, id, true);
        }
      }
    } else {
      this.rev = Math.max(this.rev, peerRev);
    }
    const maxAt = Date.now() + MAX_CLOCK_SKEW_MS;
    let merged = 0;
    for (const table of SYNC_TABLES) {
      const mine = this.records.get(table)!;
      const myTombstones = this.tombstones.get(table)!;

      for (const [id, record] of Object.entries(parsed.records?.[table] ?? {})) {
        if (!isPlainObject(record?.data)) continue;
        const at = clampStoredTime(record.at, maxAt);
        const tombstone = myTombstones.get(id);
        // Deleted here at or after their write: this side's delete still wins.
        if (tombstone !== undefined && tombstone >= at) continue;
        const existing = mine.get(id);
        // Their copy is not newer than this side's: nothing to take.
        if (existing && existing.at >= at) continue;
        mine.set(id, { at, data: clampPayloadClocks(record.data, at) });
        myTombstones.delete(id);
        this.dirtySerializedTables.add(table);
        this.appendJournal(table, id, false);
        merged += 1;
      }

      for (const [id, atRaw] of Object.entries(parsed.tombstones?.[table] ?? {})) {
        const at = clampStoredTime(atRaw, maxAt);
        if (at <= 0) continue;
        const existing = mine.get(id);
        // A record here that is newer than their delete survives, exactly as it
        // would in `push`.
        if (existing && existing.at > at) continue;
        const tombstone = myTombstones.get(id);
        if (tombstone !== undefined && tombstone >= at) continue;
        mine.delete(id);
        myTombstones.set(id, at);
        this.dirtySerializedTables.add(table);
        this.appendJournal(table, id, true);
        merged += 1;
      }
    }
    // Whatever the caller intended, this store now holds entries that are not on
    // disk yet — the write that follows (or its retry) has to happen. `fileStamp`
    // advances to the foreign bytes we just merged so a further replacement
    // before our rename is still detected.
    this.fileStamp = statAfter;
    this.dirty = true;
    log.info(
      `[sync] merged ${merged} entry(ies) from the other process's file ` +
        `(rev now ${this.rev}); both processes keep their own copy of the dataset`
    );
    return true;
  }

  /**
   * Take the flush lock, breaking a lock whose holder is provably gone.
   *
   * `flush` replaces the whole file, so its "has anyone else written since I last
   * looked?" test and its `rename` have to be one critical section. Without that,
   * two processes can both read "no foreign write", both build a snapshot that
   * omits the other's records, and both rename theirs into place — the later
   * rename discards the earlier one's records, with nothing left to detect it.
   * `foreignWriteDetected` cannot close that window on its own: it runs before
   * the rename, and two writes landing in the same millisecond with the same byte
   * length are indistinguishable to it (the collision the README cites as the
   * reason two instances must not share a home).
   *
   * `openSync(..., 'wx')` is the atomic primitive — the create fails with EEXIST
   * rather than interleaving, so acquiring it is race-free. The holder's pid goes
   * inside so a lock left by a process that died mid-flush can be broken instead
   * of blocking the store forever. A live holder is left alone (`EPERM` counts
   * as alive: the process exists, we just may not signal it) unless its lock
   * mtime is older than `FLUSH_LOCK_MAX_AGE_MS` (a wedged holder must not pin
   * the store forever). A lock that names this process — flush does not
   * re-enter — is a leftover and is reclaimed. A lock that names no pid is
   * broken only after its mtime is older than the grace window, so a peer's
   * create-then-write is not unlinked out from under it. Breaking a lock
   * re-checks inode and mtime right before unlink so one process breaking a
   * stale lock can never delete a new holder's freshly created lock.
   *
   * Held for one flush, never for the process lifetime. A lock spanning the whole
   * run would turn "another instance is using this data home" into "this one
   * cannot start", which is a worse failure than the one it prevents.
   */
  private acquireFlushLock(): boolean {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd: number | null = null;
      let created = false;
      try {
        mkdirSync(this.dataHome, { recursive: true, mode: 0o700 });
        fd = openSync(this.lockFile, 'wx', 0o600);
        created = true;
        // pid keeps the liveness probe working; the nonce makes ownership
        // verifiable. A live process paused past FLUSH_LOCK_MAX_AGE_MS can have
        // its lock reclaimed by a peer — when it wakes it must not rename its
        // stale snapshot over the peer's write or unlink the peer's lock.
        this.lockOwner = `${process.pid}\n${randomUUID()}`;
        writeFileSync(fd, this.lockOwner, { encoding: 'utf-8' });
        closeSync(fd);
        fd = null;
        return true;
      } catch (err) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // Already closed or failing filesystem.
          }
        }
        if (created) {
          this.lockOwner = '';
          // We created this lock in this iteration and failed while writing or
          // closing it: never leave an empty/partial lock behind for peers.
          try {
            unlinkSync(this.lockFile);
          } catch {
            // Best effort; the unidentified-grace path handles leftovers.
          }
        }
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          log.warn('[sync] failed to acquire flush lock', err);
          return false;
        }
        // Stale and now removed — the next attempt wins it.
        if (!this.breakStaleFlushLock()) return false;
      }
    }
    return false;
  }

  /**
   * Unlink the lock only if it is still the exact file we inspected (`ino`,
   * `mtimeMs`, `size`). Closes the race where two processes both decide to
   * break a dead holder's lock, one breaks and recreates it with its own live
   * pid, and the second then unlinks the new holder's fresh lock.
   */
  private unlinkLockIfUnchanged(before: FileStamp | null): boolean {
    const current = this.statFile(this.lockFile);
    if (!sameFileStamp(before, current)) return current === null;
    try {
      unlinkSync(this.lockFile);
      return true;
    } catch {
      return !existsSync(this.lockFile);
    }
  }

  /**
   * Drop a lock whose recorded holder no longer exists (or whose mtime is older
   * than `FLUSH_LOCK_MAX_AGE_MS`). Returns whether the lock is gone — broken
   * here, or already absent.
   */
  private breakStaleFlushLock(): boolean {
    const before = this.statFile(this.lockFile);
    let raw: string;
    try {
      raw = readFileSync(this.lockFile, 'utf-8');
    } catch {
      return !existsSync(this.lockFile); // true only if it vanished in between
    }
    const holder = Number.parseInt(raw.trim(), 10);
    if (!Number.isInteger(holder) || holder <= 0) {
      let removed = false;
      const broke = breakUnidentifiedFlushLock(
        Date.now(),
        () => statSync(this.lockFile),
        () => {
          removed = this.unlinkLockIfUnchanged(before);
          if (removed) log.warn('[sync] broke a stale flush lock that named no process');
        }
      );
      const gone = broke && (removed || !existsSync(this.lockFile));
      if (!gone) {
        log.warn('[sync] flush lock names no process and could not be broken safely; deferring');
      }
      return gone;
    }
    // Flush is synchronous and does not re-enter. A lock that still names this
    // process is a leftover from a crash between create and release; leaving it
    // would make every later flush fail.
    if (holder === process.pid) {
      const removed = this.unlinkLockIfUnchanged(before);
      if (removed) log.warn(`[sync] broke a flush lock left by this process (pid ${holder})`);
      return removed || !existsSync(this.lockFile);
    }
    if (processAlive(holder)) {
      if (before && Date.now() - before.mtimeMs > FLUSH_LOCK_MAX_AGE_MS) {
        const removed = this.unlinkLockIfUnchanged(before);
        if (removed) log.warn(`[sync] broke an aged flush lock (pid ${holder}, older than limit)`);
        return removed || !existsSync(this.lockFile);
      }
      log.warn(`[sync] another process (pid ${holder}) is flushing this store; deferring`);
      return false;
    }
    const removed = this.unlinkLockIfUnchanged(before);
    if (removed) log.warn(`[sync] broke a stale flush lock left by pid ${holder}`);
    return removed || !existsSync(this.lockFile);
  }

  /** Best-effort release; only the lock this process still owns is removed. */
  private releaseFlushLock(): void {
    if (!this.lockOwner) return;
    releaseFlushLockIfOwned(
      this.lockOwner,
      () => readFileSync(this.lockFile, 'utf-8'),
      () => unlinkSync(this.lockFile)
    );
    this.lockOwner = '';
  }

  /** True while the lock file still carries this exact flush's pid+nonce. */
  private stillOwnsFlushLock(): boolean {
    if (!this.lockOwner) return false;
    try {
      return readFileSync(this.lockFile, 'utf-8') === this.lockOwner;
    } catch {
      return false;
    }
  }

  /**
   * Assemble the version-1 on-disk JSON without re-serializing clean tables.
   * All seven table keys are always present (empty maps become `{}`) so the
   * file shape is byte-for-byte structurally identical to `JSON.stringify` of
   * the `StoreFile` object older builds write.
   */
  private buildPayloadJson(): string {
    const recordParts: string[] = [];
    const tombstoneParts: string[] = [];
    for (const table of SYNC_TABLES) {
      let cached = this.serializedTables.get(table);
      if (!cached || this.dirtySerializedTables.has(table)) {
        cached = {
          records: JSON.stringify(Object.fromEntries(this.records.get(table)!)),
          tombstones: JSON.stringify(Object.fromEntries(this.tombstones.get(table)!)),
        };
        this.serializedTables.set(table, cached);
        this.dirtySerializedTables.delete(table);
      }
      recordParts.push(`${JSON.stringify(table)}:${cached.records}`);
      tombstoneParts.push(`${JSON.stringify(table)}:${cached.tombstones}`);
    }
    if (this.journalJson === null) this.journalJson = JSON.stringify(this.journal);
    const writer = JSON.stringify({ pid: process.pid, at: Date.now() });
    return (
      `{"version":${STORE_FILE_VERSION},"rev":${JSON.stringify(this.rev)},"journal":${this.journalJson},` +
      `"records":{${recordParts.join(',')}},"tombstones":{${tombstoneParts.join(',')}},"writer":${writer}}`
    );
  }

  /**
   * Persist immediately; returns whether the data is on disk.
   *
   * A store file another process wrote in the meantime is merged in first (see
   * `mergeForeignWrite`) — never replaced by this process's snapshot alone — and
   * the whole check-then-write runs under `acquireFlushLock`.
   */
  flush(): boolean {
    // Last line of defence: even if a caller managed to mark the store dirty,
    // never write an in-memory store that failed to load over the real file.
    if (this.loadError) {
      log.error(`[sync] refusing to persist over unreadable store (${this.loadError})`);
      return false;
    }
    if (!this.dirty && existsSync(this.file)) return true;
    // Losing the lock is not an error: the holder is finishing a write this one
    // would have had to merge anyway. Defer into the same retry path a failed
    // merge already uses, so the batch is never dropped.
    if (!this.acquireFlushLock()) {
      this.scheduleFlushRetry();
      return false;
    }
    try {
      if (this.foreignWriteDetected() && !this.mergeForeignWrite()) {
        // The file belongs to someone else and cannot be read (or changed again
        // mid-merge): writing now would risk destroying their records. Stay
        // dirty and let the retry (or the next push) try again.
        this.scheduleFlushRetry();
        return false;
      }
      const tmp = `${this.file}.tmp-${process.pid}-${this.tmpCounter++}`;
      try {
        mkdirSync(this.dataHome, { recursive: true, mode: 0o700 });
        writeFileSync(tmp, this.buildPayloadJson(), { encoding: 'utf-8', mode: 0o600 });
        // Last check before rename: even a writer that ignores our lock must
        // not be clobbered by a snapshot assembled before their write landed.
        if (this.foreignWriteDetected()) {
          log.warn(
            '[sync] store changed again before rename; deferring write to merge the new state'
          );
          try {
            unlinkSync(tmp);
          } catch {
            // best effort
          }
          this.scheduleFlushRetry();
          return false;
        }
        // A peer may have reclaimed an aged lock while this process was paused
        // between the check above and this rename. Re-verify ownership at the
        // last possible moment; never clobber the file a new holder wrote.
        if (!this.stillOwnsFlushLock()) {
          log.warn('[sync] flush lock was reclaimed before rename; deferring write');
          try {
            unlinkSync(tmp);
          } catch {
            // best effort
          }
          this.scheduleFlushRetry();
          return false;
        }
        renameSync(tmp, this.file);
        chmodSync(this.file, 0o600);
        if (this.flushTimer) {
          clearTimeout(this.flushTimer);
          this.flushTimer = null;
        }
        this.fileStamp = this.statFile();
        this.dirty = false;
        this.flushFailures = 0;
        return true;
      } catch (err) {
        log.warn('[sync] failed to persist store', err);
        try {
          unlinkSync(tmp);
        } catch {
          // best effort
        }
        // The data is still in memory and the retry keeps trying, but the caller
        // (a push response) must not claim it is stored.
        this.scheduleFlushRetry();
        return false;
      }
    } finally {
      this.releaseFlushLock();
    }
  }
}

let instance: SyncStore | null = null;

/** Process-wide store bound to `HLABS_DATA_HOME` (default <repo>/.hlabs-data). */
export function getSyncStore(dataHome: string = config.dataHome): SyncStore {
  if (!instance) {
    instance = new SyncStore(dataHome);
    const marker = path.join(legacyHome, 'shared-mac-v1.done');
    if (
      dataHome === localMacHome &&
      !instance.loadFailed &&
      !existsSync(marker) &&
      existsSync(path.join(legacyHome, 'sync-store.json'))
    ) {
      const prior = new SyncStore(legacyHome);
      if (!prior.loadFailed) {
        const result = instance.push(prior.pull(0).tables);
        if (result.persisted && !result.rejected.malformed && !result.rejected.dropped) {
          try {
            writeFileSync(marker, 'v1', { mode: 0o600, flag: 'wx' });
          } catch {
            log.warn('[sync] could not mark legacy migration');
          }
        }
      }
    }
  }
  return instance;
}

export function flushSyncStore(): void {
  instance?.flush();
}

/** Test seam: drop the singleton (flush first so nothing is lost). */
export function resetSyncStoreForTests(): void {
  instance?.flush();
  instance = null;
}
