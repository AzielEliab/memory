import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { openMemory } from "../src/memory.js";
import { LOCK_FILE_NAME, RECOVER_LOCK_FILE_NAME, listLockArtifacts } from "../src/filelock.js";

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

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise((r) => child.on("close", r));
  return pid;
}

async function rows(file) {
  try {
    return (await readFile(file, "utf8")).split("\n").filter((l) => l.trim());
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

describe("AUD-120 stale-lock recovery race regression", () => {
  it("20 rounds x 8 concurrent CLI processes x 2 observes from a stale dead-pid lock: no forks, full retention, verify ok, no leftovers", async () => {
    const rounds = 20;
    const procs = 8;
    const per = 2;
    for (let round = 1; round <= rounds; round++) {
      const dir = await mkdtemp(path.join(tmpdir(), "memory-aud120-race-"));
      try {
        const seed = await runCli(["--data", dir, "observe", "--subject", "seed", "--fact", "seed fact"]);
        assert.equal(seed.code, 0, seed.err);
        const learnPath = path.join(dir, "chains", "learn.jsonl");
        const rosePath = path.join(dir, "chains", "rose.jsonl");
        const learnBefore = await readFile(learnPath);
        const roseBefore = await readFile(rosePath);

        // Pre-seed a stale lock owned by a dead pid (file format).
        const pid = await deadPid();
        await writeFile(
          path.join(dir, LOCK_FILE_NAME),
          JSON.stringify({ pid, token: "stale" + round, createdAt: Date.now() - 60_000 }),
        );
        // Occasionally also leave a stale recovery lock from a crashed recoverer.
        if (round % 2 === 0) {
          await writeFile(
            path.join(dir, RECOVER_LOCK_FILE_NAME),
            JSON.stringify({ pid, token: "stalerec" + round, createdAt: Date.now() - 60_000 }),
          );
        }

        const jobs = [];
        for (let p = 0; p < procs; p++) {
          jobs.push(
            (async () => {
              const results = [];
              for (let j = 0; j < per; j++) {
                results.push(await runCli(["--data", dir, "observe", "--subject", "r" + round + "p" + p, "--fact", "race " + round + "-" + p + "-" + j]));
              }
              return results;
            })(),
          );
        }
        const all = (await Promise.all(jobs)).flat();
        for (const r of all) assert.equal(r.code, 0, "round " + round + ": " + (r.err || r.out));

        const expected = 1 + procs * per;
        const learn = await rows(learnPath);
        const rose = await rows(rosePath);
        assert.equal(learn.length, expected, "round " + round + ": learn rows " + learn.length + " != " + expected);
        assert.equal(rose.length, expected, "round " + round + ": rose rows " + rose.length + " != " + expected);

        const learnAfter = await readFile(learnPath);
        const roseAfter = await readFile(rosePath);
        assert.ok(learnAfter.subarray(0, learnBefore.length).equals(learnBefore), "round " + round + ": learn prefix changed");
        assert.ok(roseAfter.subarray(0, roseBefore.length).equals(roseBefore), "round " + round + ": rose prefix changed");

        const app = await openMemory({ dataDir: dir });
        const v = await app.verify();
        assert.equal(v.learn.ok, true, "round " + round + ": learn verify " + JSON.stringify(v.learn.breaks));
        assert.equal(v.rose.ok, true, "round " + round + ": rose verify " + JSON.stringify(v.rose.breaks));

        const leftovers = await listLockArtifacts(dir);
        assert.deepEqual(leftovers, [], "round " + round + ": leftovers " + leftovers.join(","));
        const staleDirs = (await readdir(dir)).filter((n) => n.includes(".stale."));
        assert.deepEqual(staleDirs, []);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
});
