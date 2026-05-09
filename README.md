# `@mswjs/interceptors` per-call retention regression — minimal repro

Self-contained reproduction of a memory-retention regression in [`@mswjs/interceptors`](https://github.com/mswjs/interceptors) that appears starting in **0.40.0** and is still present in **0.41.8** (latest at the time of writing).

`FetchInterceptor` retains substantially more state per intercepted `fetch()` call than `0.36.10`, even with no listeners attached and no mock handlers registered. The retention persists across explicit `global.gc()` calls.

## Why this matters

I am not a direct user of `@mswjs/interceptors`. I'm a downstream consumer through [`@artmizu/nuxt-prometheus`](https://github.com/artmizu/nuxt-prometheus), which applies a `BatchInterceptor` to `globalThis.fetch` for the entire Nuxt 3 SSR server process to collect HTTP timing metrics. After `nuxt-prometheus` was bumped from `2.8.0` (which pinned `@mswjs/interceptors@^0.36.10`) to `3.0.1` (which pulls `^0.40.0`), our SSR server's RSS started climbing on otherwise unchanged code. Disabling the interceptor restored flat memory.

## Requirements

- Node.js `>=22` (we tested on `v24.15.0` macOS and Node 22 Linux x64)
- `pnpm` / `npm` / `yarn` — any package manager

## Run it

```bash
# Clone and install
git clone https://github.com/PatrikBird/mswjs-interceptors-leak-repro.git
cd mswjs-interceptors-leak-repro

# Compare three versions: 0.36.10 (clean), 0.40.0 (regressed), latest
pnpm add @mswjs/interceptors@0.36.10 && node --expose-gc repro.mjs v0.36.10
pnpm add @mswjs/interceptors@0.40.0  && node --expose-gc repro.mjs v0.40.0
pnpm add @mswjs/interceptors@latest  && node --expose-gc repro.mjs v0.41.8

# Control: same workload, no interceptor applied
node --expose-gc repro.mjs baseline 8000 0
```

Each run prints something like:

```
=== repro: v0.40.0 ===
  N requests        : 8000  (concurrency=20, 10870 rps)
  interceptor.apply : true
  fetch wrapped     : true
  fetch.toString()  : async (input, init) => { const requestId = createRequestId(); …
  heap delta  (MB)  : 30.90
  rss   delta (MB)  : 262.95
  external delta(MB): 0.18
  snapshot          : /tmp/mswjs-interceptors-leak-repro/snap-v0.40.0.heapsnapshot
```

It also writes a V8 heap snapshot. Use the included `count.mjs` to count retained instances:

```bash
node count.mjs snap-v0.40.0.heapsnapshot
```

## Harness arguments

```
node --expose-gc repro.mjs [LABEL] [N_REQUESTS] [APPLY=1|0] [CONCURRENCY]
```

- `LABEL` — used in stdout and the snapshot filename. Default: `unknown`.
- `N_REQUESTS` — number of `fetch()` calls. Default: `500`.
- `APPLY` — `1` to apply the `BatchInterceptor`, `0` for control. Default: `1`.
- `CONCURRENCY` — number of concurrent workers. Default: `20`.

## What the harness does

1. Spawns a tiny local HTTP server on `127.0.0.1:<random>` that:
   - Replies to `/start?i=<n>` with `302` → `/end/<unique-id>` (mimics a redirect-follow flow).
   - Replies to anything else with a small JSON body.
2. Optionally applies a `BatchInterceptor` with all three sub-interceptors (`Fetch` + `ClientRequest` + `XMLHttpRequest`), no listeners attached.
3. Forces two GCs and snapshots `process.memoryUsage()`.
4. Runs `N` fetches with `redirect: 'follow'`, `CONCURRENCY` workers in parallel, each URL unique.
5. Forces three more GCs, snapshots `process.memoryUsage()` again.
6. Writes a V8 heap snapshot to disk.
7. Prints the deltas.

## Results

After **8,000 calls**, `redirect: 'follow'`, concurrency 20, post-GC, on Node 24.15.0 macOS:

| Version             | heapUsed Δ | RSS Δ  | Δ over baseline |
| ------------------- | ---------- | ------ | --------------- |
| baseline (no apply) | 2.46 MB    | 205 MB | —               |
| **0.36.10**         | 22.9 MB    | 255 MB | +20.4 MB        |
| **0.40.0**          | 30.9 MB    | 263 MB | +28.4 MB        |
| **0.41.8** (latest) | 30.9 MB    | 267 MB | +28.5 MB        |

Retained instance counts from the heap snapshot (`count.mjs`):

|                            | baseline | 0.36.10 | 0.40.0 | 0.41.8 |
| -------------------------- | -------: | ------: | -----: | -----: |
| `URLContext`               |        5 |   3,614 |  5,743 |  5,781 |
| `URL`                      |        6 |   3,615 |  5,744 |  5,782 |
| `_HeadersList`             |        6 |   3,616 |  5,745 |  5,783 |
| `Request` / `FetchRequest` |        3 |   3,612 |  2,872 |  2,889 |
| `RequestController`        |        0 |   3,610 |    0\* |  2,889 |
| `DeferredPromise`          |        0 |  14,440 | 11,480 | 11,556 |

\* `0.40.0` retains the controller via closures rather than as a directly counted class instance — the rise in `URL` / `_HeadersList` shows the same retention is still present.

The shape that changes between `0.36.10` and `0.40.x`:

- **0.36.10**: `URL ≈ Request ≈ RequestController` — one set per logical call.
- **0.40.x+**: `URL ≈ _HeadersList ≈ 2× Request` — one URL/Headers per leg of the redirect chain (both the original and the followed redirect are retained).

Both regimes retain after explicit `global.gc()`. The regression is that **0.40.x retains roughly 40% more per call** than 0.36.10.

## Suspected cause (hypothesis only — not single-stepped)

Comparing the two `FetchInterceptor` patches:

- **0.36.10** does `pureFetch(request).then(...)` directly and clones the response only when a `response` listener is attached.
- **0.40.0** introduces a `RequestController` constructed with three closure callbacks (`passthrough`, `respondWith`, `errorWith`) and **unconditionally** calls `request.clone()` inside `passthrough` before dispatching to `pureFetch` — even when no listener is registered. For `3xx` with `redirect: 'follow'`, the wrapper's own `followFetchRedirect()` re-enters the wrapper on the redirect target, doubling per-transaction allocations.
- **0.41.8** keeps the controller/closure layout (with `FetchRequest` replacing the direct `Request` wrap) and the retention numbers are unchanged.

Candidate fix shape (speculative): skip the upfront `request.clone()` when no listener will consume it, and/or detach the controller's closure graph from `request` / `requestId` once `responsePromise` resolves so finalization doesn't have to walk back through the closure to release undici state.

## License

MIT
