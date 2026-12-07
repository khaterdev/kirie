import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalServerRestarter,
  LocalServerWatchdog,
  TelegramUploadTimeoutError,
  isLocalApiRoot,
  uploadTimeoutMs,
  UPLOAD_TIMEOUT_MAX_MS,
} from "./local-server.js";

const MB = 1024 * 1024;
const log = { info: vi.fn(), warn: vi.fn() };

describe("uploadTimeoutMs", () => {
  it("is 120 s plus 2 s per started MB", () => {
    expect(uploadTimeoutMs(0)).toBe(120_000);
    expect(uploadTimeoutMs(52)).toBe(122_000);
    expect(uploadTimeoutMs(13.4 * MB)).toBe(120_000 + 14 * 2_000);
    expect(uploadTimeoutMs(Number.NaN)).toBe(120_000);
  });

  it("caps at 75 min, enough for 2 GB", () => {
    expect(uploadTimeoutMs(2000 * MB)).toBe(120_000 + 2000 * 2_000);
    expect(uploadTimeoutMs(2048 * MB)).toBe(120_000 + 2048 * 2_000);
    expect(uploadTimeoutMs(2300 * MB)).toBe(UPLOAD_TIMEOUT_MAX_MS);
    expect(uploadTimeoutMs(10_000 * MB)).toBe(UPLOAD_TIMEOUT_MAX_MS);
  });
});

describe("isLocalApiRoot", () => {
  it("matches only servers on this machine", () => {
    expect(isLocalApiRoot("http://127.0.0.1:8081")).toBe(true);
    expect(isLocalApiRoot("http://localhost:8081/")).toBe(true);
    expect(isLocalApiRoot("http://[::1]:8081")).toBe(true);
    expect(isLocalApiRoot("https://api.telegram.org")).toBe(false);
    expect(isLocalApiRoot("http://10.0.0.5:8081")).toBe(false);
    expect(isLocalApiRoot(undefined)).toBe(false);
    expect(isLocalApiRoot("not a url")).toBe(false);
  });
});

describe("TelegramUploadTimeoutError", () => {
  it("names the method, deadline and size, and does not read as a transient network error", () => {
    const e = new TelegramUploadTimeoutError("sendDocument", 148_000, 13.4 * MB);
    expect(e.message).toBe("Upload to Telegram timed out after 148 s (sendDocument, 13.4 MB)");
    expect(new TelegramUploadTimeoutError("sendVoice", 122_000, 9).message).toBe("Upload to Telegram timed out after 122 s (sendVoice, 1 KB)");
    expect(e.message.toLowerCase()).not.toMatch(/network|gateway timeout|etimedout/);
  });
});

describe("LocalServerRestarter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("restarts at most once per 10 minutes", async () => {
    let now = 1_000_000;
    const doRestart = vi.fn(async () => {});
    const r = new LocalServerRestarter(doRestart, log, () => now);
    expect(await r.restart("a")).toBe(true);
    now += 9 * 60_000;
    expect(await r.restart("b")).toBe(false);
    now += 2 * 60_000;
    expect(await r.restart("c")).toBe(true);
    expect(doRestart).toHaveBeenCalledTimes(2);
  });

  it("shares one restart between concurrent callers", async () => {
    let release!: () => void;
    const doRestart = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const r = new LocalServerRestarter(doRestart, log);
    const a = r.restart("a");
    const b = r.restart("b");
    release();
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(doRestart).toHaveBeenCalledTimes(1);
  });

  it("tells a caller whose upload started before the latest restart that it may retry", async () => {
    let now = 1_000_000;
    const r = new LocalServerRestarter(vi.fn(async () => {}), log, () => now);
    await r.restart("first");
    now += 60_000;
    expect(await r.restart("started before", 1_000_000 - 5_000)).toBe(true);
    expect(await r.restart("started after", 1_000_000 + 5_000)).toBe(false);
  });

  it("reports a failed restart as not restarted, and logs it", async () => {
    const r = new LocalServerRestarter(vi.fn(async () => { throw new Error("launchctl: no such job"); }), log);
    expect(await r.restart("x")).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ restartErr: expect.any(Error) }), "local Bot API server restart failed");
  });
});

describe("LocalServerWatchdog", () => {
  let dir: string;
  const NOW = Date.now();
  const minsAgo = (m: number) => (NOW - m * 60_000) / 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), "kirie-tgapi-tmp-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function tmpFile(name: string, ageMin: number) {
    const p = join(dir, name);
    writeFileSync(p, "x");
    utimesSync(p, minsAgo(ageMin), minsAgo(ageMin));
  }

  function make(inFlight: { startedAt: number; deadlineAt: number }[] = [], restarted = true) {
    const doRestart = vi.fn(async () => { if (!restarted) throw new Error("fail"); });
    const restarter = new LocalServerRestarter(doRestart, log, () => NOW);
    const wd = new LocalServerWatchdog({ tmpDir: dir, restarter, inFlight: () => inFlight, log, now: () => NOW });
    return { wd, doRestart, restarter };
  }

  it("does nothing when the temp dir is empty or missing", async () => {
    expect(await make().wd.check()).toBe("ok");
    rmSync(dir, { recursive: true, force: true });
    const { wd, doRestart } = make();
    expect(await wd.check()).toBe("ok");
    expect(doRestart).not.toHaveBeenCalled();
  });

  it("ignores temp files younger than 10 minutes (uploads in progress)", async () => {
    tmpFile("a", 3);
    const { wd, doRestart } = make();
    expect(await wd.check()).toBe("ok");
    expect(doRestart).not.toHaveBeenCalled();
  });

  it("restarts the server when a temp file is stuck and no upload of ours is in flight", async () => {
    tmpFile("stuck", 15);
    const { wd, doRestart } = make();
    expect(await wd.check()).toBe("restarted");
    expect(doRestart).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("1 upload temp file(s)") }), "restarting the local Bot API server");
  });

  it("leaves a stuck file alone while one of our uploads is inside its deadline", async () => {
    tmpFile("big", 15);
    const { wd, doRestart } = make([{ startedAt: NOW - 20 * 60_000, deadlineAt: NOW + 30 * 60_000 }]);
    expect(await wd.check()).toBe("busy");
    expect(doRestart).not.toHaveBeenCalled();
  });

  it("restarts when our in-flight upload is past its deadline too", async () => {
    tmpFile("stuck", 15);
    const { wd, doRestart } = make([{ startedAt: NOW - 20 * 60_000, deadlineAt: NOW - 1 }]);
    expect(await wd.check()).toBe("restarted");
    expect(doRestart).toHaveBeenCalledTimes(1);
  });

  it("ignores files left over from before the last restart, so it does not loop", async () => {
    tmpFile("leftover", 15);
    const { wd, doRestart, restarter } = make();
    expect(await wd.check()).toBe("restarted");
    // Same instant: the leftover is older than the restart, so it no longer counts.
    expect(await wd.check()).toBe("ok");
    expect(restarter.lastRestart).toBe(NOW);
    expect(doRestart).toHaveBeenCalledTimes(1);
  });

  it("reports skipped when the restart fails", async () => {
    tmpFile("stuck", 15);
    const { wd } = make([], false);
    expect(await wd.check()).toBe("skipped");
  });
});
