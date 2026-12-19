/**
 * AUD-120: cross-process exclusive lock for the append-only learn/rose ledger.
 *
 * Lock file: <vault>/.learn-rose.lock (a regular file holding JSON owner
 * metadata). Zero external dependencies; Node has no built-in flock.
 *
 * Acquisition is a single atomic step: the complete owner payload
 * ({ pid, token, createdAt }) is written to a process-unique temp file first,
 * then published at the lock path with link(2). link() fails with EEXIST if the
 * lock exists, and the published file is already complete, so there is no
 * window where the lock exists without valid owner metadata. If the filesystem
 * does not support hard links (EPERM/ENOTSUP/EOPNOTSUPP/EXDEV), fall back to
 * open(lockPath, "wx").
 *
 * Stale-lock recovery never renames or moves a lock. It runs only while the
 * caller holds the recovery lock (<vault>/.learn-rose.recover.lock, acquired
 * the same atomic way, released in finally). While holding it, recovery
 * re-stats and re-reads the lock, confirms the owner pid is dead (or the
 * content is unreadable past the grace period) AND that (dev, ino) and token
 * still match the earlier observation, and only then unlinks it. Release also
 * unlinks only if (dev, ino) and token still identify this holder's lock.
 *
 * Residual, documented: POSIX unlink() removes whatever is at a path, it cannot
 * target a specific inode. A recovery-lock holder that is paused (e.g.
 * SIGSTOP) past RECOVER_TTL_MS could therefore have its recovery lock judged
 * stale; the re-checks narrow but cannot close that window portably.
 *
 * The lock lives beside the chains directory and is never part of the ledger:
 * chains/*.jsonl are only ever appended.
 *
 * Author: Aziel Eliab. SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readFile, writeFile, link, open, stat, lstat, unlink, rmdir, readdir } from "node:fs/promises";
import path from "node:path";

export const LOCK_DIR_NAME = ".learn-rose.lock"; // kept for API compatibility; the lock is now a file
export const LOCK_FILE_NAME = ".learn-rose.lock";
export const RECOVER_LOCK_FILE_NAME = ".learn-rose.recover.lock";
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_STALE_GRACE_MS = 5_000;
export const RECOVER_TTL_MS = 10_000;

const NO_HARDLINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK"]);

function lockError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * Wave 4A (AuditBot P3 on AUD-120): a symlink planted at a lock path is never
 * followed and never removed. Fail closed with a labeled error instead.
 */
async function assertNotSymlink(p, name) {
  let st;
  try {
    st = await lstat(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw lockError(
      "MEMORY-LOCK-SYMLINK",
      `MEMORY-LOCK-SYMLINK: ${name} is a symbolic link; refusing to follow or remove it. Inspect and remove it manually if it is unexpected.`,
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return Boolean(err && err.code === "EPERM");
  }
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function ownerPid(owner) {
  if (!owner || typeof owner !== "object") return null;
  return Number.isInteger(owner.pid) ? owner.pid : null;
}

function ownerCreated(owner) {
  if (!owner || typeof owner !== "object") return null;
  const v = Number.isFinite(owner.createdAt) ? owner.createdAt : owner.created_ms;
  return Number.isFinite(v) ? v : null;
}

/**
 * Snapshot the lock at p: stat + parsed owner. Returns null if absent.
 * Supports the legacy directory lock (.learn-rose.lock/owner.json) from the
 * previous implementation so an upgrade can still recover it.
 */
async function snapshot(p) {
  let st;
  try {
    // lstat: never follow a symlink at the lock path.
    st = await lstat(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw lockError(
      "MEMORY-LOCK-SYMLINK",
      `MEMORY-LOCK-SYMLINK: ${path.basename(p)} is a symbolic link; refusing to follow or remove it. Inspect and remove it manually if it is unexpected.`,
    );
  }
  try {
    st = await stat(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  let owner = null;
  try {
    const raw = await readFile(st.isDirectory() ? path.join(p, "owner.json") : p, "utf8");
    const parsed = JSON.parse(raw);
    owner = parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    owner = null;
  }
  return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory(), owner };
}

function sameLock(a, b) {
  if (!a || !b) return false;
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  const ta = a.owner && typeof a.owner.token === "string" ? a.owner.token : null;
  const tb = b.owner && typeof b.owner.token === "string" ? b.owner.token : null;
  return ta === tb;
}

function isStaleSnapshot(s, graceMs, ttlMs) {
  if (!s) return false;
  const pid = ownerPid(s.owner);
  if (pid !== null) {
    if (pidAlive(pid)) return false;
    if (ttlMs !== undefined) {
      const created = ownerCreated(s.owner);
      const since = created !== null ? created : s.mtimeMs;
      if (Date.now() - since <= ttlMs) return false;
    }
    return true;
  }
  // No readable owner pid. With link() publication this only happens for a
  // corrupt lock or the open("wx") fallback mid-write: require the grace.
  return Date.now() - s.mtimeMs > graceMs;
}

/** Atomically publish a complete lock file. Returns handle or null if contended. */
async function publish(lockPath, token) {
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  const tmp = `${lockPath}.${process.pid}.${token}.tmp`;
  try {
    await writeFile(tmp, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
    try {
      await link(tmp, lockPath);
    } catch (err) {
      if (err && err.code === "EEXIST") return null;
      if (!err || !NO_HARDLINK.has(err.code)) throw err;
      // Fallback for filesystems without hard links.
      let fh;
      try {
        fh = await open(lockPath, "wx", 0o600);
      } catch (err2) {
        if (err2 && err2.code === "EEXIST") return null;
        throw err2;
      }
      try {
        await fh.writeFile(payload, "utf8");
        await fh.sync();
      } catch (err3) {
        // Remove only the incomplete file this call created.
        await fh.close().catch(() => {});
        fh = null;
        await unlink(lockPath).catch(() => {});
        throw err3;
      } finally {
        if (fh) await fh.close();
      }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
  // link()/open("wx") succeeded, so this process owns the lock even if the
  // follow-up stat fails; record identity when available.
  const mine = await snapshot(lockPath).catch(() => null);
  return mine && mine.owner && mine.owner.token === token ? mine : { token, unknownIdentity: true };
}

async function removeIfSame(lockPath, expected) {
  const now = await snapshot(lockPath);
  if (!sameLock(now, expected)) return false;
  try {
    if (now.isDirectory) {
      // Wave 4A (AuditBot P3): a legacy directory lock holding anything besides
      // owner.json is not ours to clean. Refuse before touching it.
      const entries = await readdir(lockPath).catch((err) => {
        if (err && err.code === "ENOENT") return [];
        throw err;
      });
      const extra = entries.filter((n) => n !== "owner.json");
      if (extra.length) {
        throw lockError(
          "MEMORY-LOCK-LEGACY-NOTEMPTY",
          `MEMORY-LOCK-LEGACY-NOTEMPTY: legacy directory lock ${path.basename(lockPath)} contains unexpected entries (${extra.length}); refusing to remove unknown contents. Inspect it manually.`,
        );
      }
      await unlink(path.join(lockPath, "owner.json")).catch(() => {});
      try {
        await rmdir(lockPath);
      } catch (err) {
        if (err && err.code === "ENOTEMPTY") {
          throw lockError(
            "MEMORY-LOCK-LEGACY-NOTEMPTY",
            `MEMORY-LOCK-LEGACY-NOTEMPTY: legacy directory lock ${path.basename(lockPath)} is not empty; refusing to remove unknown contents. Inspect it manually.`,
          );
        }
        throw err;
      }
    } else {
      await unlink(lockPath);
    }
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

async function releaseOwned(lockPath, token, mine) {
  const now = await snapshot(lockPath);
  if (!now || !now.owner || now.owner.token !== token) return; // not ours: never remove it
  if (mine && !mine.unknownIdentity && (now.dev !== mine.dev || now.ino !== mine.ino)) return;
  await unlink(lockPath).catch(() => {});
}

async function acquireRecovery(recoverPath, deadline, graceMs) {
  const token = newToken();
  let delay = 3;
  for (;;) {
    const mine = await publish(recoverPath, token);
    if (mine) return { token, mine };
    const seen = await snapshot(recoverPath);
    if (seen && isStaleSnapshot(seen, graceMs, RECOVER_TTL_MS)) {
      // Recovery-lock holder is dead (or unreadable past grace) and past TTL.
      // Re-check identity right before unlinking; never touch a live holder.
      const again = await snapshot(recoverPath);
      if (sameLock(seen, again) && isStaleSnapshot(again, graceMs, RECOVER_TTL_MS)) {
        await removeIfSame(recoverPath, again);
      }
      continue;
    }
    if (Date.now() >= deadline) return null;
    await sleep(delay + Math.floor(Math.random() * delay));
    delay = Math.min(delay * 2, 50);
  }
}

/** Returns true if a stale lock was removed (or vanished), false otherwise. */
async function recoverStale(lockPath, recoverPath, graceMs, deadline) {
  const observed = await snapshot(lockPath);
  if (!observed) return true;
  if (!isStaleSnapshot(observed, graceMs)) return false;
  const rec = await acquireRecovery(recoverPath, deadline, graceMs);
  if (!rec) return false;
  try {
    // Re-stat and re-read while holding the recovery lock.
    const now = await snapshot(lockPath);
    if (!now) return true;
    if (!sameLock(observed, now)) return false;
    if (!isStaleSnapshot(now, graceMs)) return false;
    return await removeIfSame(lockPath, now);
  } finally {
    await releaseOwned(recoverPath, rec.token, rec.mine);
  }
}

/**
 * Run fn while holding the exclusive cross-process lock for vaultDir.
 * Waits with bounded backoff up to timeoutMs, then fails closed with an error.
 */
export async function withFileLock(vaultDir, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const graceMs = Number.isFinite(options.staleGraceMs) ? options.staleGraceMs : DEFAULT_STALE_GRACE_MS;
  await mkdir(vaultDir, { recursive: true });
  const lockPath = path.join(vaultDir, LOCK_FILE_NAME);
  const recoverPath = path.join(vaultDir, RECOVER_LOCK_FILE_NAME);
  const token = newToken();
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  let mine = null;
  for (;;) {
    await assertNotSymlink(lockPath, LOCK_FILE_NAME);
    await assertNotSymlink(recoverPath, RECOVER_LOCK_FILE_NAME);
    mine = await publish(lockPath, token);
    if (mine) break;
    if (await recoverStale(lockPath, recoverPath, graceMs, deadline)) {
      continue;
    }
    if (Date.now() >= deadline) {
      const e = new Error(`MEMORY-LOCK-TIMEOUT: could not acquire ${LOCK_FILE_NAME} within ${timeoutMs} ms`);
      e.code = "MEMORY-LOCK-TIMEOUT";
      throw e;
    }
    await sleep(delay + Math.floor(Math.random() * delay));
    delay = Math.min(delay * 2, 100);
  }
  try {
    return await fn();
  } finally {
    await releaseOwned(lockPath, token, mine);
  }
}

/** Test helper: list leftover lock/temp artifacts in a vault dir. */
export async function listLockArtifacts(vaultDir) {
  let names = [];
  try {
    names = await readdir(vaultDir);
  } catch {
    return [];
  }
  return names.filter(
    (n) =>
      n === LOCK_FILE_NAME ||
      n === RECOVER_LOCK_FILE_NAME ||
      n.includes(".stale.") ||
      (n.startsWith(".learn-rose.") && n.endsWith(".tmp")),
  );
}

