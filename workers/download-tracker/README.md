# memory download tracker

Worker name: `memory-download-tracker`.

This source is the landing and counted download. It is not deployed by tests or by a pull request. A deploy happens only after an explicit operator OK (Cap-7 ≠ ICANN, paid sat HELD, Remain-OFF).

Expected route after that deploy: `https://memory-download-tracker.vibelock.workers.dev/`

`GET /download` and `GET /go` return `public/memory-0.1.0.tar.gz` with HTTP 200 (`Content-Type: application/gzip`, `Content-Disposition: attachment`). The archive is the repository tree at package.json version **0.1.0**. GitHub Releases has no asset. Do not invent another version.

## Count

KV binding `DOWNLOADS`. The checked-in id in `wrangler.toml` (`fe0e052b40b94833a4c00381af43ef2c`) is the live `MEMORY_DOWNLOADS` namespace. Forks that self-host should create their own KV namespace.

Key layout: `memory|owner|repo|branch|fork`.

`GET /` counts a page view. `GET /download` counts a download. Totals on `GET /count` and `GET /stats` sum every branch and fork. `POST /event` records a fork or branch when the caller sends `{owner,repo,branch,fork}`.

Human/bot display uses strategy (b): `views_bot = views - views_human` and the same for downloads. Threshold 30. Pre-split remainder displays as bot. Counters are never reset, sampled, or inflated.

`/v1`, `/mcp`, and `/v1/mesh/*` do not increment. GET never enables mesh. FragGate stays the executable door: `/v1/fraggate/*` and `/v1/mesh/*` proxy to aziel-runtime. This Worker does not append to the learn ledger.

## Local

```bash
cd workers/download-tracker
npm install
npx wrangler dev
```

Open the printed local URL. `GET /download` serves the archive from `public/`.

Rebuild the archive from the repository root:

```bash
node workers/download-tracker/scripts/pack-archive.mjs
```

Author: Aziel Eliab. Apache-2.0. Forks always allowed.
