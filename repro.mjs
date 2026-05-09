// Self-contained MSW-interceptor leak repro (v2: configurable, with concurrency).
//
// Usage: node --expose-gc repro.mjs [LABEL] [N_REQUESTS] [APPLY=1|0] [CONCURRENCY]

import http from 'node:http'
import v8 from 'node:v8'
import { BatchInterceptor } from '@mswjs/interceptors'
import { ClientRequestInterceptor } from '@mswjs/interceptors/ClientRequest'
import { FetchInterceptor } from '@mswjs/interceptors/fetch'
import { XMLHttpRequestInterceptor } from '@mswjs/interceptors/XMLHttpRequest'

const LABEL = process.argv[2] ?? 'unknown'
const N = parseInt(process.argv[3] ?? '500', 10)
const APPLY = (process.argv[4] ?? '1') !== '0'
const CONCURRENCY = parseInt(process.argv[5] ?? '20', 10)
const PORT = 18000 + Math.floor(Math.random() * 1000)

let txn = 0
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/start')) {
    txn++
    const id = `${Date.now().toString(36)}-${txn}-${Math.random().toString(36).slice(2, 10)}`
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
}

const fetchSrc = globalThis.fetch.toString().slice(0, 100).replace(/\s+/g, ' ')
const hasPatchSym = Object.getOwnPropertySymbols(globalThis.fetch).some(
  (s) => s.toString() === 'Symbol(isPatchedModule)'
)

if (typeof globalThis.gc === 'function') {
  globalThis.gc()
  globalThis.gc()
}
const before = process.memoryUsage()

let done = 0
async function worker() {
  while (done < N) {
    const i = done++
    if (i >= N) break
    const r = await fetch(`http://127.0.0.1:${PORT}/start?i=${i}`, { redirect: 'follow' })
    await r.text()
  }
}
const t0 = Date.now()
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
const dt = Date.now() - t0

if (typeof globalThis.gc === 'function') {
  globalThis.gc(); globalThis.gc(); globalThis.gc()
}
const after = process.memoryUsage()

const snapPath = `/tmp/msw-leak-repro/snap-${LABEL}.heapsnapshot`
v8.writeHeapSnapshot(snapPath)

const mb = (n) => (n / 1024 / 1024).toFixed(2)
console.log('=== repro:', LABEL, '===')
console.log('  N requests        :', N, ` (concurrency=${CONCURRENCY}, ${(N / (dt / 1000)).toFixed(0)} rps)`)
console.log('  interceptor.apply :', APPLY)
console.log('  fetch wrapped     :', hasPatchSym)
console.log('  fetch.toString()  :', fetchSrc, '…')
console.log('  heap delta  (MB)  :', mb(after.heapUsed - before.heapUsed))
console.log('  rss   delta (MB)  :', mb(after.rss - before.rss))
console.log('  external delta(MB):', mb(after.external - before.external))
console.log('  snapshot          :', snapPath)

server.close()
process.exit(0)
