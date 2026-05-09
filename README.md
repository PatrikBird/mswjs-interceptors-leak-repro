# `@mswjs/interceptors` `FetchInterceptor` native-memory leak — minimal repro

Self-contained reproduction of a native-memory leak in [`@mswjs/interceptors`](https://github.com/mswjs/interceptors) that appears starting in **0.40.0**, is still present in **0.41.8**, and is amplified by `redirect: 'follow'` traffic.

The leak shows up as **RSS growth**, not JS heap growth — V8 heap snapshots stay clean, but the process holds on to undici-side native handles (sockets, zlib contexts, response buffers).

Tracking issue: <https://github.com/mswjs/interceptors/issues/783>.

## Why this matters

I'm not a direct user of `@mswjs/interceptors`. I'm a downstream consumer through [`@artmizu/nuxt-prometheus`](https://github.com/artmizu/nuxt-prometheus), which applies a `BatchInterceptor` to `globalThis.fetch` for the entire Nuxt 3 SSR server process to collect HTTP timing metrics. After `nuxt-prometheus` was bumped from `2.8.0` (which pinned `@mswjs/interceptors@^0.36.10`) to `3.0.1` (which pulls `^0.40.0`), our SSR server's RSS started climbing on otherwise unchanged code. Disabling the interceptor restored flat memory.

## Requirements

- Node.js `>=22`
- `pnpm` / `npm` / `yarn`

## Run it

```bash
git clone https://github.com/PatrikBird/mswjs-interceptors-leak-repro.git
cd mswjs-interceptors-leak-repro
pnpm install

# Control: same workload, no interceptor applied
node --expose-gc repro.mjs baseline 50000 0

# Compare three versions
pnpm add @mswjs/interceptors@0.36.10 && node --expose-gc repro.mjs v0.36.10 50000 1
pnpm add @mswjs/interceptors@0.40.0  && node --expose-gc repro.mjs v0.40.0  50000 1
pnpm add @mswjs/interceptors@latest  && node --expose-gc repro.mjs v0.41.8  50000 1

# Production-shape: with a "response" listener attached (mimics @artmizu/nuxt-prometheus)
node --expose-gc repro.mjs v0.41.8L 50000 1 1
```

Each run prints `process.memoryUsage()` deltas after a pumped GC and writes a V8 heap snapshot. The relevant signal is **`rss delta`** — the JS heap stays small even when RSS climbs hundreds of MB.

## Harness arguments

```
node --expose-gc repro.mjs [LABEL] [N] [APPLY=1|0] [LISTENER=0|1] [CONCURRENCY]
```

- `LABEL` — used in stdout and the snapshot filename. Default: `unknown`.
- `N` — number of `fetch()` calls. Default: `50000`.
- `APPLY` — `1` to apply the `BatchInterceptor`, `0` for control. Default: `1`.
- `LISTENER` — `1` to attach a `response` listener (mimics `@artmizu/nuxt-prometheus`), `0` otherwise. Default: `0`.
- `CONCURRENCY` — number of concurrent workers. Default: `20`.

## What the harness does

1. Spawns a tiny local HTTP server on `127.0.0.1:<random>` that replies to `/start?i=<n>` with `302` → `/end/<unique-id>` (mimics a redirect-follow flow).
2. Optionally applies a `BatchInterceptor` with all three sub-interceptors (`Fetch` + `ClientRequest` + `XMLHttpRequest`), with or without a `response` listener.
3. Forces two GCs and snapshots `process.memoryUsage()`.
4. Runs `N` fetches with `redirect: 'follow'`, `CONCURRENCY` workers in parallel, each URL unique.
5. Forces five more GCs **interleaved with `setImmediate` ticks** so FinalizationRegistry callbacks can drain.
6. Snapshots `process.memoryUsage()` again and writes a V8 heap snapshot.
7. Prints the deltas.

The pumped-GC step is important: without yielding to the event loop between collections, the snapshot reflects queue depth, not actual retention, and overstates the regression.

## Results

After **50,000 calls**, `redirect: 'follow'`, concurrency 20, post-pumped-GC, on Node 24.15.0 macOS:

| Run                              | heap Δ | RSS Δ  | over baseline |
| -------------------------------- | ------ | ------ | ------------- |
| baseline (no interceptor)        | 2.1 MB | 227 MB | —             |
| **0.36.10**                      | 2.6 MB | 408 MB | +181 MB       |
| **0.41.8** (latest, no listener) | 4.0 MB | 684 MB | +457 MB       |
| **0.41.8** (latest, + listener)  | 3.6 MB | 691 MB | +464 MB       |

Note that **JS heap deltas stay tiny** — under 5 MB across the board. The leak is in native memory only visible via RSS. The interceptor's own JS-side bookkeeping is small; what compounds are the undici handles transitively pinned by it.

## Root cause

`handleRequest` in `src/utils/handleRequest.ts` attaches an `'abort'` listener to `request.signal` with `{ once: true }`, so the listener self-removes only when an abort fires. For requests that complete normally — the overwhelming majority — the listener stays attached forever.

Undici keeps internal references to the request after `fetch` returns (keepalive socket metadata, etc.), keeping `request.signal` reachable. The still-attached listener pins its closure (`requestAbortPromise` and the surrounding scope), which transitively pins per-request undici state. At sustained traffic this compounds into the RSS growth above.

The same listener pattern exists in `0.36.10`, which is why it also leaks (just less amplified — the surrounding scope captured by the closure was smaller before the `0.40.0` rewrite to `RequestController`-with-callbacks).

**Fix:** detach the abort listener in `handleRequest` once the request has settled (try/finally). Verified locally to reduce the +457 MB regression to +12 MB at 50k calls (~97% reduction). PR linked from <https://github.com/mswjs/interceptors/issues/783>.

## License

MIT
