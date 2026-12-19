// Wave 4A: AuditBot P3 follow-ups on AUD-120 file lock.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, lstat, readdir, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { withFileLock, LOCK_FILE_NAME, RECOVER_LOCK_FILE_NAME } from "../src/filelock.js";

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise((r) => child.on("close", r));
  return pid;
}

describe("Wave 4A file lock P3", () => {
  it("fails closed immediately on a dangling symlink at .learn-rose.lock and leaves it in place", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-dangling-"));
    const lockPath = path.join(dir, LOCK_FILE_NAME);
    await symlink(path.join(dir, "does-not-exist"), lockPath);
    let ran = false;
    const started = Date.now();
    await assert.rejects(
      withFileLock(dir, async () => {
        ran = true;
      }, { timeoutMs: 1500 }),
      (err) => err.code === "MEMORY-LOCK-SYMLINK" && /MEMORY-LOCK-SYMLINK/.test(err.message),
    );
    assert.equal(ran, false);
    assert.ok(Date.now() - started < 1000, "should fail immediately, not spin until timeout");
    assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
    const leftovers = (await readdir(dir)).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });

  it("refuses a symlink at .learn-rose.lock that points at a real file without following it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-symlink-"));
    const target = path.join(dir, "elsewhere.json");
    const pid = await deadPid();
    await writeFile(target, JSON.stringify({ pid, token: "x", createdAt: 0 }));
    const lockPath = path.join(dir, LOCK_FILE_NAME);
    await symlink(target, lockPath);
    await assert.rejects(withFileLock(dir, async () => "ran", { timeoutMs: 1500 }), /MEMORY-LOCK-SYMLINK/);
    assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
    assert.equal(JSON.parse(await readFile(target, "utf8")).token, "x");
  });

  it("refuses a symlink at the recovery lock path", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-recover-symlink-"));
    await symlink(path.join(dir, "missing"), path.join(dir, RECOVER_LOCK_FILE_NAME));
    await assert.rejects(withFileLock(dir, async () => "ran", { timeoutMs: 1500 }), /MEMORY-LOCK-SYMLINK/);
    assert.equal((await lstat(path.join(dir, RECOVER_LOCK_FILE_NAME))).isSymbolicLink(), true);
  });

  it("fails cleanly with a labeled error when a stale legacy directory lock has an extra file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-legacy-extra-"));
    const lockDir = path.join(dir, LOCK_FILE_NAME);
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: await deadPid(), token: "dead", created_ms: 0 }));
    await writeFile(path.join(lockDir, "extra.txt"), "unknown");
    let ran = false;
    await assert.rejects(
      withFileLock(dir, async () => {
        ran = true;
      }, { timeoutMs: 1500 }),
      (err) => err.code === "MEMORY-LOCK-LEGACY-NOTEMPTY" && /MEMORY-LOCK-LEGACY-NOTEMPTY/.test(err.message),
    );
    assert.equal(ran, false);
    assert.deepEqual((await readdir(lockDir)).sort(), ["extra.txt", "owner.json"]);
  });

  it("fails cleanly when an owner-less legacy directory lock past grace has an extra file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-legacy-extra2-"));
    const lockDir = path.join(dir, LOCK_FILE_NAME);
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "stray"), "unknown");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockDir, old, old);
    await assert.rejects(withFileLock(dir, async () => "ran", { timeoutMs: 1500 }), /MEMORY-LOCK-LEGACY-NOTEMPTY/);
    assert.deepEqual(await readdir(lockDir), ["stray"]);
  });

  it("still recovers a stale legacy directory lock that holds only owner.json", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-wave4-legacy-ok-"));
    const lockDir = path.join(dir, LOCK_FILE_NAME);
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: await deadPid(), token: "dead", created_ms: 0 }));
    assert.equal(await withFileLock(dir, async () => "ran", { timeoutMs: 1500 }), "ran");
    assert.deepEqual(await readdir(dir), []);
  });
});
