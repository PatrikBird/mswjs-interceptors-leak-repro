// Self-contained reproduction of the FetchInterceptor abort-listener leak.
//
// Usage: node --expose-gc repro.mjs [LABEL] [N] [APPLY=1|0] [LISTENER=0|1] [CONCURRENCY]
//
// Examples:
//   node --expose-gc repro.mjs baseline 50000 0
//   node --expose-gc repro.mjs v0.41.8  50000 1 0
//   node --expose-gc repro.mjs v0.41.8L 50000 1 1   # mimic @artmizu/nuxt-prometheus

import http from 'node:http'
import v8 from 'node:v8'
import { BatchInterceptor } from '@mswjs/interceptors'
import { ClientRequestInterceptor } from '@mswjs/interceptors/ClientRequest'
import { FetchInterceptor } from '@mswjs/interceptors/fetch'
import { XMLHttpRequestInterceptor } from '@mswjs/interceptors/XMLHttpRequest'

const LABEL = process.argv[2] ?? 'unknown'
const N = parseInt(process.argv[3] ?? '50000', 10)
const APPLY = (process.argv[4] ?? '1') !== '0'
const LISTENER = (process.argv[5] ?? '0') !== '0'
const CONCURRENCY = parseInt(process.argv[6] ?? '20', 10)
const PORT = 18000 + Math.floor(Math.random() * 1000)

if (typeof globalThis.gc !== 'function') {
  console.error('Run with --expose-gc')
  process.exit(1)
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/start')) {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    res.writeHead(302, { Location: `http://127.0.0.1:${PORT}/end/${id}` })
    res.end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true, path: req.url }))
})
await new Promise((r) => server.listen(PORT, r))

if (APPLY) {
  const interceptor = new BatchInterceptor({
    name: 'leak-repro',
    interceptors: [
      new XMLHttpRequestInterceptor(),
      new ClientRequestInterceptor(),
      new FetchInterceptor(),
    ],
  })
  interceptor.apply()
  // @artmizu/nuxt-prometheus attaches a per-request "response" listener for
  // HTTP timing metrics; toggle this to match production shape.
  if (LISTENER) interceptor.on('response', () => {})
}

globalThis.gc()
globalThis.gc()
const before = process.memoryUsage()

let done = 0
async function worker() {
  while (done < N) {
    const i = done++
    if (i >= N) break
    const r = await fetch(`http://127.0.0.1:${PORT}/start?i=${i}`, {
      redirect: 'follow',
    })
    await r.text()
  }
}
const t0 = Date.now()
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
const dt = Date.now() - t0

// Pumped GC: yield to the event loop between collections so
// FinalizationRegistry callbacks can fire. Without this, the snapshot
// reflects queue depth, not actual retention.
const tick = () => new Promise((r) => setImmediate(r))
for (let i = 0; i < 5; i++) {
  globalThis.gc()
  await tick()
}
const after = process.memoryUsage()

const snapPath = `./snap-${LABEL}.heapsnapshot`
v8.writeHeapSnapshot(snapPath)

const mb = (n) => (n / 1024 / 1024).toFixed(2)
console.log('=== repro:', LABEL, '===')
console.log(
  '  N requests        :',
  N,
  `(concurrency=${CONCURRENCY}, ${(N / (dt / 1000)).toFixed(0)} rps)`
)
console.log('  interceptor.apply :', APPLY)
console.log('  response listener :', LISTENER)
console.log('  heap delta  (MB)  :', mb(after.heapUsed - before.heapUsed))
console.log('  rss   delta (MB)  :', mb(after.rss - before.rss))
console.log('  external delta(MB):', mb(after.external - before.external))
console.log('  snapshot          :', snapPath)

server.close()
process.exit(0)
