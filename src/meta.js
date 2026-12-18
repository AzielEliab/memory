/**
 * Bounded ChainLock memory metadata. Secrets/raw payloads never enter the stamp.
 * Author: Aziel Eliab only.
 */

export const MEMORY_META_CAP = 2048;
/** Hard recursion depth cap. Containers deeper than this are replaced (fail closed). */
export const MEMORY_META_MAX_DEPTH = 8;
export const SECRET_KEYS = Object.freeze([
  "password",
  "secret",
  "token",
  "authorization",
  "api_key",
  "apikey",
  "cookie",
  "private_key",
  "raw",
  "payload_b64",
  "bytes",
]);

/**
 * Secret key tokens. A key is secret when any of its tokens (split on
 * `_`, `-`, `.`, whitespace, and camelCase boundaries) is in this set, so
 * `access_token`, `refreshToken`, `apiKey`, `x-api-key`, `client_secret`,
 * `db_password`, and `auth_header` are scrubbed while `monkey`, `keyboard`,
 * `author`, and `tokenizer_version` pass through.
 */
const SECRET_TOKENS = new Set([
  "secret",
  "secrets",
  "token",
  "tokens",
  "password",
  "passwords",
  "passwd",
  "pwd",
  "passphrase",
  "apikey",
  "apikeys",
  "auth",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "bearer",
  "jwt",
  "session",
  "sessionid",
  "privatekey",
]);

/** Adjacent token pairs that together name a secret (e.g. `api_key`, `privateKey`, `x-api-key`). */
const SECRET_PAIRS = new Set(["api key", "private key", "access key", "secret key", "signing key", "session key"]);

const DEPTH_CAPPED = "[depth-capped]";

function clip(text, cap) {
  const s = text == null ? "" : String(text);
  if (s.length <= cap) return s;
  return s.slice(0, cap);
}

export function keyTokens(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

export function isSecretKey(key) {
  const lower = String(key).toLowerCase();
  if (SECRET_KEYS.includes(lower)) return true;
  const compact = lower.replace(/[^a-z0-9]+/g, "");
  if (SECRET_KEYS.includes(compact)) return true;
  const tokens = keyTokens(key);
  for (const t of tokens) {
    if (SECRET_TOKENS.has(t)) return true;
  }
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    if (SECRET_PAIRS.has(`${tokens[i]} ${tokens[i + 1]}`)) return true;
  }
  return false;
}

function scrubValue(v, depth, seen) {
  if (v === undefined || typeof v === "function" || typeof v === "symbol") return undefined;
  if (v === null) return null;
  if (typeof v === "string") return clip(v, depth === 0 ? 240 : 120);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v;
  if (typeof v === "bigint") return clip(v.toString(), 120);
  if (typeof v !== "object") return undefined;
  if (depth >= MEMORY_META_MAX_DEPTH) return DEPTH_CAPPED;
  if (seen.has(v)) return DEPTH_CAPPED;
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const cap = depth === 0 ? 12 : 8;
      const out = [];
      for (const item of v.slice(0, cap)) {
        const s = scrubValue(item, depth + 1, seen);
        out.push(s === undefined ? null : s);
      }
      return out;
    }
    return scrubObject(v, depth, seen);
  } finally {
    seen.delete(v);
  }
}

function scrubObject(obj, depth, seen) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k);
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (isSecretKey(key)) continue;
    if (v === undefined) continue;
    const s = scrubValue(v, depth + 1, seen);
    if (s === undefined) continue;
    Object.defineProperty(out, key, { value: s, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function boundMemoryMeta(raw) {
  if (raw == null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = scrubObject(raw, 0, new Set([raw]));
  const json = JSON.stringify(out);
  if (json.length > MEMORY_META_CAP) {
    return { memory_id: out.memory_id || null, kind: out.kind || null, truncated: true };
  }
  return out;
}
