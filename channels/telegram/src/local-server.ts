/**
 * Self-healing for a self-hosted telegram-bot-api server (channels.telegram.apiRoot on this machine).
 *
 * On 2026-12-07 the local server, after 13 days up, accepted every multipart upload into its
 * temp dir and then never forwarded it to Telegram: the HTTP request never returned, and every
 * outgoing file (documents, photos, voice notes) hung until grammY's 500 s client timeout.
 * Text and downloads kept working. A restart of the server fixed it.
 *
 * Three parts:
 *   - uploadTimeoutMs: a per-upload deadline scaled to the file size, so a dead server fails fast.
 *   - LocalServerRestarter: `launchctl kickstart -k` for the server's launchd job, at most once
 *     per 10 minutes, shared by the adapter's retry and the watchdog.
 *   - LocalServerWatchdog: a cheap periodic look at the server's temp dir. A file that has sat
 *     there for more than 10 minutes while Kirie has no upload in flight is an upload the server
 *     is holding, so the server is restarted. Nothing is sent to any chat.
 */

import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** launchd job of the local server (see ~/Library/LaunchAgents/com.codingjet.telegram-bot-api.plist). */
export const LOCAL_SERVER_LAUNCHD_LABEL = "com.codingjet.telegram-bot-api";
/** The server's --temp-dir (see ~/.kirie/telegram-bot-api.sh). */
export const DEFAULT_LOCAL_SERVER_TMP_DIR = join(homedir(), ".kirie", "telegram-bot-api", "tmp");

const MB = 1024 * 1024;
/** Base allowance for any upload, plus 2 s per MB. */
export const UPLOAD_TIMEOUT_BASE_MS = 120_000;
export const UPLOAD_TIMEOUT_PER_MB_MS = 2_000;
/** 2 GB (the local server's limit) at 2 s/MB is ~70 min; nothing legitimate takes longer than 75. */
export const UPLOAD_TIMEOUT_MAX_MS = 75 * 60_000;
/** Server restarts, from the adapter or the watchdog, are at most this frequent. */
export const RESTART_MIN_INTERVAL_MS = 10 * 60_000;
/** A server temp file older than this, with no upload of ours in flight, is a stuck upload. */
export const STUCK_UPLOAD_AFTER_MS = 10 * 60_000;
export const WATCHDOG_INTERVAL_MS = 2 * 60_000;

/** Deadline for one upload of `bytes` bytes (unknown size counts as 0). */
export function uploadTimeoutMs(bytes: number): number {
  const mb = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / MB) : 0;
  return Math.min(UPLOAD_TIMEOUT_BASE_MS + mb * UPLOAD_TIMEOUT_PER_MB_MS, UPLOAD_TIMEOUT_MAX_MS);
}

/** True when the Bot API root is a server on this machine (the only kind we can restart). */
export function isLocalApiRoot(apiRoot: string | undefined): boolean {
  if (!apiRoot) return false;
  try {
    const host = new URL(apiRoot).hostname.replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/** Thrown when an upload passes its deadline. The message avoids "network" so the pipeline
 * does not queue it as a transient error; it names the file in the reply instead. */
export class TelegramUploadTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number, readonly bytes: number) {
    const size = bytes <= 0 ? "" : bytes < MB ? `, ${Math.ceil(bytes / 1024)} KB` : `, ${(bytes / MB).toFixed(1)} MB`;
    super(`Upload to Telegram timed out after ${Math.round(timeoutMs / 1000)} s (${method}${size})`);
    this.name = "TelegramUploadTimeoutError";
  }
}

export interface RestartLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/** Default restart: kickstart the launchd job (kills and relaunches it). */
export function kickstartLocalServer(label = LOCAL_SERVER_LAUNCHD_LABEL): Promise<void> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return new Promise((resolve, reject) => {
    execFile("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], { timeout: 30_000 }, (err, _out, stderr) => {
      if (err) reject(new Error(`launchctl kickstart ${label} failed: ${String(stderr || err.message).trim()}`));
      else resolve();
    });
  });
}

/**
 * Restarts the local server, at most once per RESTART_MIN_INTERVAL_MS. Concurrent callers share
 * one restart, and a caller whose upload started before the latest restart is told it may retry.
 */
export class LocalServerRestarter {
  private lastRestartAt: number | undefined;
  private inProgress: Promise<boolean> | undefined;

  constructor(
    private readonly doRestart: () => Promise<void>,
    private readonly log: RestartLogger,
    private readonly now: () => number = Date.now,
    private readonly minIntervalMs = RESTART_MIN_INTERVAL_MS,
  ) {}

  get lastRestart(): number | undefined {
    return this.lastRestartAt;
  }

  /**
   * Restart now if allowed. Resolves true when the server was restarted for this call, or was
   * restarted at or after `since` (so whatever was stuck since then has had its restart).
   */
  async restart(reason: string, since?: number): Promise<boolean> {
    if (this.inProgress) return this.inProgress;
    const now = this.now();
    if (this.lastRestartAt !== undefined && now - this.lastRestartAt < this.minIntervalMs) {
      const covered = since !== undefined && this.lastRestartAt >= since;
      this.log.warn(
        { reason, lastRestartAt: new Date(this.lastRestartAt).toISOString(), covered },
        covered
          ? "local Bot API server was already restarted since this upload started"
          : "local Bot API server restart skipped (rate limit: once per 10 min)",
      );
      return covered;
    }
    this.lastRestartAt = now;
    this.log.warn({ reason }, "restarting the local Bot API server");
    this.inProgress = this.doRestart().then(
      () => {
        this.log.info({ reason }, "local Bot API server restarted");
        return true;
      },
      (err: unknown) => {
        this.log.warn({ reason, restartErr: err }, "local Bot API server restart failed");
        return false;
      },
    ).finally(() => {
      this.inProgress = undefined;
    });
    return this.inProgress;
  }
}

export interface InFlightUpload {
  startedAt: number;
  deadlineAt: number;
}

export interface WatchdogOptions {
  tmpDir: string;
  restarter: LocalServerRestarter;
  inFlight: () => Iterable<InFlightUpload>;
  log: RestartLogger;
  now?: () => number;
  stuckAfterMs?: number;
  intervalMs?: number;
}

export type WatchdogResult = "ok" | "busy" | "restarted" | "skipped";

/** Periodic stuck-upload check. Reads one directory; never touches a chat. */
export class LocalServerWatchdog {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly now: () => number;
  private readonly stuckAfterMs: number;

  constructor(private readonly opts: WatchdogOptions) {
    this.now = opts.now ?? Date.now;
    this.stuckAfterMs = opts.stuckAfterMs ?? STUCK_UPLOAD_AFTER_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), this.opts.intervalMs ?? WATCHDOG_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async check(): Promise<WatchdogResult> {
    if (this.running) return "busy";
    this.running = true;
    try {
      const now = this.now();
      const stuck = await this.stuckFiles(now);
      if (stuck.length === 0) return "ok";
      // One of our own uploads is still inside its deadline: its timeout and retry handle it.
      for (const u of this.opts.inFlight()) {
        if (u.deadlineAt > now) return "busy";
      }
      const oldestMin = Math.round((now - Math.min(...stuck.map((f) => f.mtimeMs))) / 60_000);
      const restarted = await this.opts.restarter.restart(
        `watchdog: ${stuck.length} upload temp file(s) in ${this.opts.tmpDir} unchanged for ${oldestMin} min`,
      );
      return restarted ? "restarted" : "skipped";
    } catch (err) {
      this.opts.log.warn({ watchdogErr: err }, "local Bot API server watchdog check failed");
      return "ok";
    } finally {
      this.running = false;
    }
  }

  /** Temp files untouched for stuckAfterMs, ignoring any left over from before the last restart. */
  private async stuckFiles(now: number): Promise<{ name: string; mtimeMs: number }[]> {
    let names: string[];
    try {
      names = await readdir(this.opts.tmpDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const since = this.opts.restarter.lastRestart ?? 0;
    const out: { name: string; mtimeMs: number }[] = [];
    for (const name of names) {
      try {
        const s = await stat(join(this.opts.tmpDir, name));
        if (s.isFile() && s.mtimeMs < now - this.stuckAfterMs && s.mtimeMs >= since) {
          out.push({ name, mtimeMs: s.mtimeMs });
        }
      } catch {
        // Removed between readdir and stat: the upload finished.
      }
    }
    return out;
  }
}
