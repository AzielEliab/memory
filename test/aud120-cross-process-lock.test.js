import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, readdir, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { openMemory } from "../src/memory.js";
import { withFileLock, LOCK_DIR_NAME } from "../src/filelock.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.js");

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

async function lines(file) {
  try {
    return (await readFile(file, "utf8")).split("\n").filter((l) => l.trim());
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

describe("AUD-120 cross-process ledger lock", () => {
  it("serializes concurrent CLI processes so learn and rose chains stay intact and append-only", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-"));
    const seed = await runCli(["--data", dir, "observe", "--subject", "seed", "--fact", "seed fact"]);
    assert.equal(seed.code, 0, seed.err);
    const learnPath = path.join(dir, "chains", "learn.jsonl");
    const rosePath = path.join(dir, "chains", "rose.jsonl");
    const learnBefore = await readFile(learnPath);
    const roseBefore = await readFile(rosePath);

    const procs = 6;
    const per = 4;
    const jobs = [];
    for (let p = 0; p < procs; p++) {
      jobs.push(
        (async () => {
          const results = [];
          for (let j = 0; j < per; j++) {
            results.push(await runCli(["--data", dir, "observe", "--subject", `s${p}`, "--fact", `fact ${p}-${j}`]));
          }
          return results;
        })(),
      );
    }
    const all = (await Promise.all(jobs)).flat();
    for (const r of all) assert.equal(r.code, 0, r.err || r.out);

    const expected = 1 + procs * per;
    assert.equal((await lines(learnPath)).length, expected);
    assert.equal((await lines(rosePath)).length, expected);

    // Append-only: the pre-existing bytes are an exact prefix of the new files.
    const learnAfter = await readFile(learnPath);
    const roseAfter = await readFile(rosePath);
    assert.ok(learnAfter.subarray(0, learnBefore.length).equals(learnBefore));
    assert.ok(roseAfter.subarray(0, roseBefore.length).equals(roseBefore));

    const verify = await runCli(["--data", dir, "verify"]);
    assert.equal(verify.code, 0, verify.out + verify.err);
    const parsed = JSON.parse(verify.out);
    assert.equal(parsed.learn.ok, true);
    assert.equal(parsed.rose.ok, true);

    // Lock released afterwards.
    assert.equal(await exists(path.join(dir, LOCK_DIR_NAME)), false);
    const leftovers = (await readdir(dir)).filter((n) => n.includes(".stale."));
    assert.deepEqual(leftovers, []);
  });

  it("serializes concurrent in-process writers from separate Vault instances", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-inst-"));
    const apps = await Promise.all(Array.from({ length: 4 }, () => openMemory({ dataDir: dir })));
    const results = await Promise.all(
      apps.flatMap((app, i) =>
        Array.from({ length: 5 }, (_, j) => app.observe({ subject: `i${i}`, fact: `inst ${i}-${j}` })),
      ),
    );
    for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
    const v = await apps[0].verify();
    assert.equal(v.learn.ok, true);
    assert.equal(v.rose.ok, true);
    assert.equal((await lines(path.join(dir, "chains", "learn.jsonl"))).length, 20);
  });

  it("recovers a stale lock left by a dead process", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-stale-"));
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = dead.pid;
    await new Promise((r) => dead.on("close", r));
    const lockDir = path.join(dir, LOCK_DIR_NAME);
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: deadPid, token: "dead", created_ms: Date.now() }));
    const app = await openMemory({ dataDir: dir });
    const r = await app.observe({ subject: "stale", fact: "after crash" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(await exists(lockDir), false);
  });

  it("recovers an owner-less lock older than the grace period", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-noowner-"));
    const lockDir = path.join(dir, LOCK_DIR_NAME);
    await mkdir(lockDir);
    const old = new Date(Date.now() - 60_000);
    await utimes(lockDir, old, old);
    const result = await withFileLock(dir, async () => "ran", { timeoutMs: 2000 });
    assert.equal(result, "ran");
    assert.equal(await exists(lockDir), false);
  });

  it("does not steal a live holder's lock and fails closed on timeout", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-live-"));
    const lockDir = path.join(dir, LOCK_DIR_NAME);
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, token: "live", created_ms: 0 }));
    let ran = false;
    await assert.rejects(
      withFileLock(dir, async () => {
        ran = true;
      }, { timeoutMs: 300 }),
      /MEMORY-LOCK-TIMEOUT/,
    );
    assert.equal(ran, false);
    const owner = JSON.parse(await readFile(path.join(lockDir, "owner.json"), "utf8"));
    assert.equal(owner.token, "live");
  });

  it("releases the lock when the critical section throws", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-throw-"));
    await assert.rejects(withFileLock(dir, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await exists(path.join(dir, LOCK_DIR_NAME)), false);
  });
});
