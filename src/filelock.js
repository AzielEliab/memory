/**
 * AUD-120: cross-process exclusive lock for the append-only learn/rose ledger.
 *
 * Uses an atomic lock directory (mkdir is atomic on local filesystems and works
 * the same on Linux, macOS and Windows; Node has no built-in flock). Zero
 * external dependencies. The lock lives beside the chains directory and is
 * never part of the ledger: chains/*.jsonl are only ever appended.
 *
 * Stale locks (owner process gone, or owner file missing/unreadable for longer
 * than the grace period) are broken by an atomic rename, so only one waiter can
 * take a given stale lock. Release only removes the lock if this holder still
 * owns it (token match).
 *
 * Author: Aziel Eliab. SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, readFile, writeFile, rename, rm, stat, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

export const LOCK_DIR_NAME = ".learn-rose.lock";
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const DEFAULT_STALE_GRACE_MS = 5_000;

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

async function readOwner(lockDir) {
  try {
    const raw = await readFile(path.join(lockDir, "owner.json"), "utf8");
    const owner = JSON.parse(raw);
    return owner && typeof owner === "object" ? owner : null;
  } catch {
    return null;
  }
}

async function isStale(lockDir, graceMs) {
  let st;
  try {
    st = await stat(lockDir);
  } catch {
    return false; // vanished; caller retries mkdir
  }
  const owner = await readOwner(lockDir);
  if (owner && Number.isInteger(owner.pid)) {
    if (pidAlive(owner.pid)) return false;
    // Owner is gone.
    return true;
  }
  // No readable owner: the creator may still be writing owner.json.
  return Date.now() - st.mtimeMs > graceMs;
}

async function breakStale(lockDir, graceMs) {
  const tomb = `${lockDir}.stale.${process.pid}.${newToken()}`;
  try {
    await rename(lockDir, tomb);
  } catch {
    return false; // someone else broke or released it first
  }
  // Re-check what was actually moved: if a live holder acquired the lock
  // between our staleness check and the rename, put it back untouched.
  if (!(await isStale(tomb, graceMs))) {
    try {
      await rename(tomb, lockDir);
    } catch {
      // lockDir exists again; handled by the re-check below
    }
    if (!(await isStale(tomb, graceMs))) return false;
  }
  await rm(tomb, { recursive: true, force: true });
  return true;
}

async function release(lockDir, token) {
  const owner = await readOwner(lockDir);
  if (!owner || owner.token !== token) return; // not ours (was broken as stale)
  try {
    await unlink(path.join(lockDir, "owner.json"));
  } catch {
    // already gone
  }
  try {
    await rmdir(lockDir);
  } catch {
    // already gone or replaced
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
  const lockDir = path.join(vaultDir, LOCK_DIR_NAME);
  const token = newToken();
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  for (;;) {
    try {
      await mkdir(lockDir);
      try {
        await writeFile(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ pid: process.pid, token, created_ms: Date.now() }),
          { encoding: "utf8", flag: "wx" },
        );
      } catch (err) {
        await rm(lockDir, { recursive: true, force: true });
        throw err;
      }
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (await isStale(lockDir, graceMs)) {
        await breakStale(lockDir, graceMs);
        continue;
      }
      if (Date.now() >= deadline) {
        const e = new Error(`MEMORY-LOCK-TIMEOUT: could not acquire ${LOCK_DIR_NAME} within ${timeoutMs} ms`);
        e.code = "MEMORY-LOCK-TIMEOUT";
        throw e;
      }
      await sleep(delay + Math.floor(Math.random() * delay));
      delay = Math.min(delay * 2, 100);
    }
  }
  try {
    return await fn();
  } finally {
    await release(lockDir, token);
  }
}
