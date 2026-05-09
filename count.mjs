// Count Request / URLContext / Gunzip / DeferredPromise instances in a snapshot.
import { readFileSync } from 'node:fs'

const path = process.argv[2]
const snap = JSON.parse(readFileSync(path, 'utf8'))
const meta = snap.snapshot.meta
const FC = meta.node_fields.length
const NT = meta.node_types[0]
const NF = meta.node_fields
const TYPE = NF.indexOf('type')
const NAME = NF.indexOf('name')
const SIZE = NF.indexOf('self_size')
const strings = snap.strings
const nodes = snap.nodes
const totalNodes = nodes.length / FC

const wanted = new Set([
  'Request', 'FetchRequest', 'Response', 'FetchResponse',
  '_HeadersList', '_Headers', 'URL', 'URLContext',
  'Gunzip', 'Zlib', 'TLSSocket', 'DeferredPromise', 'RequestController',
  'AbortSignal', 'Pool', 'Client', 'FinalizationRegistry', 'WeakRef',
])
const counts = new Map()
for (let n = 0; n < totalNodes; n++) {
  const type = NT[nodes[n * FC + TYPE]]
  const name = strings[nodes[n * FC + NAME]] ?? ''
  if (type === 'object' && wanted.has(name)) {
    const sz = nodes[n * FC + SIZE]
    let b = counts.get(name)
    if (!b) { b = { count: 0, size: 0 }; counts.set(name, b) }
    b.count++
    b.size += sz
  }
}

console.log(`=== ${path} ===`)
const sorted = [...counts.entries()].sort((a, b) => b[1].count - a[1].count)
for (const [name, b] of sorted) {
  console.log(`  ${name.padEnd(20)} count=${b.count.toString().padStart(7)}  size=${b.size}`)
}
// Native buckets
let arrayBuf = 0, zlibMem = 0
for (let n = 0; n < totalNodes; n++) {
  const type = NT[nodes[n * FC + TYPE]]
  const name = strings[nodes[n * FC + NAME]] ?? ''
  const sz = nodes[n * FC + SIZE]
  if (type === 'native') {
    if (name.includes('JSArrayBufferData')) arrayBuf += sz
    if (name.includes('zlib_memory')) zlibMem += sz
  }
}
console.log(`  JSArrayBufferData (native bytes): ${(arrayBuf / 1024 / 1024).toFixed(2)} MB`)
console.log(`  zlib_memory (native bytes):       ${(zlibMem / 1024 / 1024).toFixed(2)} MB`)
