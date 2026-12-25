// Expose the output boards only in this test build.
const { execFileSync } = require('node:child_process')
const bytes = execFileSync(
  'clang',
  [
    '--target=wasm32',
    '-msimd128',
    '-O3',
    '-nostdlib',
    '-fno-builtin',
    '-Wl,--no-entry,--strip-all,--export=input,--export=classify,--export=output',
    '-x',
    'c',
    '-',
    '-o',
    '-'
  ],
  {
    cwd: __dirname,
    input: '#include "sweep.c"\nword *output(word t) { return boards[t & 1]+1; }\n'
  }
)
const w = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
const a = new Uint32Array(w.memory.buffer, w.input(), 32)
const b = new Uint32Array(w.memory.buffer, w.output(1), 32)
let checks = 0
for (const n of [24, 32]) {
  // Pack disjoint 3x3 neighborhoods. Only the centers are checked.
  const width = Math.floor(n / 3)
  const capacity = width * width
  for (let base = 0; base < 512; base += capacity) {
    a.fill(0)
    const cases = []
    for (let j = 0; j < capacity && base + j < 512; j++) {
      const x = 3 * (j % width) + 1,
        y = 3 * Math.floor(j / width) + 1,
        bits = j + base
      let neighbors = 0
      for (let k = 0; k < 9; k++)
        if ((bits >> k) & 1) {
          a[y - 1 + Math.floor(k / 3)] |= 1 << (x - 1 + (k % 3))
          if (k !== 4) neighbors++
        }
      // Convert logical coordinates to each kernel's internal layout.
      const row =
        n === 24 ? (y % 6) * 4 + Math.floor(y / 6) : (y % 4) * 8 + (x % 2) * 4 + Math.floor(y / 8)
      const shift = n === 24 ? x : Math.floor(x / 2) + 16 * ((y >> 2) & 1)
      cases.push([row, shift, neighbors + 9 * ((bits >> 4) & 1)])
    }
    for (let rule = 0; rule < 262144; rule++) {
      w.classify(n, rule, 1)
      for (const [row, shift, bit] of cases) {
        if (((b[row] >>> shift) & 1) !== ((rule >>> bit) & 1))
          throw Error([n, rule, base, row, shift, bit])
        checks++
      }
    }
  }
}
console.log(checks, 'local outputs correct')

// Compare full boards even when both classifiers reach the generation limit.
const assert = require('node:assert/strict')
const js = require('./engine.js')(32)
let state = 42
const seed = Uint32Array.from(
  { length: 32 },
  () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
)
for (const rule of [2, 170])
  for (const id of [0, 42, 262143]) {
    let rows = seed.slice(),
      next = new Uint32Array(32)
    rows[0] ^= id ^ (id >>> 1)
    a.set(rows)
    js.setRule(rule)
    const limit = 10000
    assert.equal(w.classify(32, rule, limit), limit * 8 + 4)
    for (let t = 0; t < limit; t++) {
      js.step(rows, next)
      const tmp = rows
      rows = next
      next = tmp
    }
    const packed = new Uint32Array(w.memory.buffer, w.output(limit), 32)
    for (let y = 0; y < 32; y++)
      for (let x = 0; x < 32; x++) {
        const row = (y % 4) * 8 + (x % 2) * 4 + Math.floor(y / 8)
        const shift = Math.floor(x / 2) + 16 * ((y >> 2) & 1)
        assert.equal((packed[row] >>> shift) & 1, (rows[y] >>> x) & 1, [rule, id, x, y].join(','))
      }
  }
console.log('Long-run SIMD boards match JavaScript')
