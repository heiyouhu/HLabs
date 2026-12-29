import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TAIL_LINES = 200;
/** How many rotated files to keep (`<file>.1` … `<file>.N`). */
const ROTATION_GENERATIONS = 3;

/**
 * Strip credential-shaped substrings before anything is written to disk.
 *
 * The child server's stdout/stderr is piped into this logger verbatim
 * (server-manager), and that stream carries upstream error bodies. The web
 * server redacts its own log lines, but a child that logs a secret — or a stack
 * trace quoting a URL with a key — would land here unredacted and persist in
 * `~/Library/Logs/HLabs/`, which users are asked to attach to bug reports.
 *
 * Kept deliberately broad: over-redacting a log line is harmless, leaking a key
 * into a shared log file is not.
 */
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /tvly-[A-Za-z0-9_-]{8,}/gi,
  /deepseek-[A-Za-z0-9_-]{8,}/gi,
  /ghp_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[bpasr]-[A-Za-z0-9-]{10,}/g,
  /glpat-[A-Za-z0-9_-]{8,}/g,
  /\b(authorization|proxy-authorization)\b["']?\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9._~+/-]*\s+[^\s"',;]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token|session[_-]?id|cookie|signature|sig)\w*["']?\s*[:=]\s*["']?[^\s"',;&]{6,}/gi,
  /[?&](api[_-]?key|key|token|access[_-]?token|secret|password|sig|signature)=[^\s"'&]+/gi,
  /\bx-api-key["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
];

export function redactLogLine(line: string): string {
  let out = line;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '***');
  }
  return out;
}

/**
 * Append-only log file with size-based rotation (`<file>` → `<file>.1`) plus a
 * multi-generation rotation chain, and an in-memory tail used by crash dialogs.
 * Writes are synchronous: log volume is low (a boot line here and there), and
 * losing a crash's last lines to a buffered stream would defeat the point.
 *
 * Construction NEVER throws. `mkdirSync` used to run unguarded while the caller
 * assigned the result at module scope (`mainLogger = new FileLogger(...)`), so an
 * unwritable log directory threw before `app.whenReady()` was even scheduled:
 * the process stayed alive with no window, no log line, and a clean-looking
 * exit. A logger that cannot be created degrades to stderr instead.
 */
export class FileLogger {
  private readonly tail: string[] = [];
  /** Set when the log file could not be created; writes go to stderr only. */
  private readonly disabledReason: string | null = null;

  constructor(
    private readonly file: string,
    private readonly label: string,
    private readonly maxBytes = DEFAULT_MAX_BYTES
  ) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
    } catch (err) {
      this.disabledReason = err instanceof Error ? err.message : String(err);
      // stderr is the only channel left (Electron forwards it to the macOS log).
      console.error(`[${label}] file logging disabled: ${this.disabledReason}`);
    }
  }

  /** True when the log file could not be opened (writes are discarded). */
  get disabled(): boolean {
    return this.disabledReason !== null;
  }

  /**
   * Rotate `<file>.<n>` → `<file>.<n+1>` and `<file>` → `<file>.1`, keeping
   * `ROTATION_GENERATIONS` generations. A single slot (the previous behaviour)
   * meant a crash loop could push the interesting lines out of the only backup.
   */
  private rotateIfNeeded(): void {
    try {
      if (statSync(this.file).size <= this.maxBytes) return;
      const oldest = `${this.file}.${ROTATION_GENERATIONS}`;
      if (existsSync(oldest)) unlinkSync(oldest);
      for (let gen = ROTATION_GENERATIONS - 1; gen >= 1; gen -= 1) {
        const from = `${this.file}.${gen}`;
        if (existsSync(from)) renameSync(from, `${this.file}.${gen + 1}`);
      }
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // Missing file / transient FS error: keep appending to the current file.
    }
  }

  write(message: string): void {
    const entry = redactLogLine(`${new Date().toISOString()} ${message}`);
    this.tail.push(entry);
    if (this.tail.length > MAX_TAIL_LINES) this.tail.shift();
    if (this.disabledReason) return;
    try {
      this.rotateIfNeeded();
      appendFileSync(this.file, `${entry}\n`, 'utf-8');
    } catch {
      // A logger must never take the app down.
    }
  }

  info(message: string): void {
    this.write(`[INFO] [${this.label}] ${message}`);
    console.log(`[${this.label}] ${message}`);
  }

  warn(message: string): void {
    this.write(`[WARN] [${this.label}] ${message}`);
    console.warn(`[${this.label}] ${message}`);
  }

  error(message: string): void {
    this.write(`[ERROR] [${this.label}] ${message}`);
    console.error(`[${this.label}] ${message}`);
  }

  /** Last lines written (main.log tail for the crash dialog). */
  tailText(): string {
    return this.tail.join('\n');
  }
}
