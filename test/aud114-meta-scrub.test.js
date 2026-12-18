import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boundMemoryMeta, isSecretKey, MEMORY_META_MAX_DEPTH } from "../src/meta.js";

const SK = "sk-live-AUD114-DO-NOT-STORE";

describe("AUD-114 recursive meta scrub", () => {
  it("scrubs compound secret keys by token", () => {
    for (const k of ["access_token", "refresh_token", "refreshToken", "apiKey", "x-api-key", "x_api_key", "client_secret", "db_password", "auth_header", "bearer_token", "Authorization", "session_id", "privateKey", "jwt", "user_credentials", "passwd", "pwd"]) {
      assert.equal(isSecretKey(k), true, k);
    }
    const out = boundMemoryMeta({ access_token: SK, client_secret: SK, apiKey: SK, "x-api-key": SK, db_password: SK, auth_header: SK, refreshToken: SK, note: "kept" });
    assert.deepEqual(out, { note: "kept" });
  });

  it("keeps benign keys that merely contain secret substrings", () => {
    for (const k of ["monkey", "keyboard", "author", "tokenizer_version", "secretary_note", "authority_label"]) {
      assert.equal(isSecretKey(k), false, k);
    }
    const out = boundMemoryMeta({ monkey: "m", keyboard: "k", author: "Aziel Eliab", tokenizer_version: 2, memory_id: "akm_1", kind: "memory_observation" });
    assert.deepEqual(out, { monkey: "m", keyboard: "k", author: "Aziel Eliab", tokenizer_version: 2, memory_id: "akm_1", kind: "memory_observation" });
  });

  it("scrubs objects inside arrays and nested arrays", () => {
    const out = boundMemoryMeta({
      items: [{ access_token: SK, name: "a" }, { nested: { client_secret: SK, ok: 1 } }],
      matrix: [[{ apiKey: SK, keep: true }]],
    });
    assert.deepEqual(out.items, [{ name: "a" }, { nested: { ok: 1 } }]);
    assert.deepEqual(out.matrix, [[{ keep: true }]]);
    assert.equal(JSON.stringify(out).includes(SK), false);
  });

  it("scrubs deep nesting and caps depth fail-closed", () => {
    const out = boundMemoryMeta({ a: { b: { c: { d: { db_password: SK, ok: "yes" } } } } });
    assert.deepEqual(out, { a: { b: { c: { d: { ok: "yes" } } } } });
    let deep = { refresh_token: SK, leaf: 1 };
    for (let i = 0; i < MEMORY_META_MAX_DEPTH + 4; i += 1) deep = { down: deep };
    const capped = boundMemoryMeta(deep);
    const s = JSON.stringify(capped);
    assert.equal(s.includes(SK), false);
    assert.equal(s.includes("depth-capped"), true);
  });

  it("handles cycles without throwing", () => {
    const a = { name: "x" };
    a.self = a;
    const out = boundMemoryMeta({ a });
    assert.equal(out.a.name, "x");
  });

  it("never writes compound or array-nested secrets into append-only learn.jsonl", async () => {
    const { openMemory } = await import("../src/memory.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aud114-"));
    const app = await openMemory({ dataDir: dir });
    const res = await app.forwardLearn({
      k: "memory_observation",
      subject: "harbor",
      fact: "the tide table matched the log",
      memory: {
        memory_id: "akm_aud114",
        kind: "memory_observation",
        access_token: SK,
        client_secret: SK,
        apiKey: SK,
        creds: [{ access_token: SK, label: "a" }],
        deep: { l1: { l2: { refreshToken: SK, keep: "yes" } } },
        monkey: "kept",
        keyboard: "kept",
      },
    });
    assert.notEqual(res.ok, false, JSON.stringify(res));
    const raw = fs.readFileSync(path.join(dir, "chains", "learn.jsonl"), "utf8");
    assert.equal(raw.includes(SK), false, raw);
    assert.equal(raw.includes("akm_aud114"), true);
    assert.equal(raw.includes("monkey"), true);
  });
});
