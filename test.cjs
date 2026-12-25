const assert = require('node:assert/strict')
const life = require('./engine.js')
function reference(rows, rule) {
  const n = rows.length,
    out = new Uint32Array(n)
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      let count = 0
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          if (dx || dy) count += (rows[(y + dy + n) % n] >>> ((x + dx + n) % n)) & 1
      const bit = count + 9 * ((rows[y] >>> x) & 1)
      out[y] |= ((rule >>> bit) & 1) << x
    }
  return out
}
const engine = life(8),
  classic = 8 + 512 * 12
const empty = new Uint32Array(8),
  full = empty.slice().fill(255)
const h = empty.slice(),
  v = empty.slice(),
  block = empty.slice()
h[0] = 131
v[0] = v[1] = v[7] = 1
block[0] = block[7] = 129
for (const [rule, a, b, c, kind] of [
  [1 + 512 * 256, empty, full, full, 2],
  [1, empty, full, empty, 3],
  [classic, h, v, h, 3],
  [classic, block, block, block, 2],
  [0, full, empty, empty, 1]
]) {
  engine.setRule(rule)
  const out = empty.slice()
  engine.step(a, out)
  assert.deepEqual(out, b)
  engine.step(b, out)
  assert.deepEqual(out, c)
  assert.equal(engine.classify(a, rule, 8)[0], kind)
}
assert.equal(engine.classify(h, classic, 1)[0], 4)
let rng = 42
for (const n of [4, 8, 24, 31, 32]) {
  const sim = life(n),
    rows = new Uint32Array(n),
    out = rows.slice()
  for (let i = 0; i < (n === 4 ? 262144 : 500); i++) {
    const rule = n === 4 ? i : rng & 262143
    for (let y = 0; y < n; y++) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
      rows[y] = rng >>> (32 - n)
    }
    sim.setRule(rule)
    sim.step(rows, out)
    assert.deepEqual(out, reference(rows, rule))
  }
}
console.log('Fixtures and 264144 differential checks passed')

// Compare both outcome and exact stopping generation across the two backends.
const source = require('node:fs').readFileSync(__dirname + '/sweep.js', 'utf8')
const bytes = Buffer.from(source.match(/"([^"]+)"/)[1], 'base64')
const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
function checkSweep(seed, rules, limit) {
  const n = seed.length,
    js = life(n)
  new Uint32Array(wasm.memory.buffer, wasm.input(), n).set(seed)
  for (const rule of rules) {
    const [kind, t] = js.classify(seed, rule, limit)
    assert.equal(wasm.classify(n, rule, limit), t * 8 + kind, 'size ' + n + ' rule ' + rule)
  }
}
// Exercise every SIMD strip boundary and changes confined to a late group.
for (const n of [24, 32]) {
  for (let y = 0; y < n; y++) {
    const rows = new Uint32Array(n)
    rows[y] = 1
    checkSweep(rows, [classic], 8)
    rows[y] = rows[(y + 1) % n] = 3
    checkSweep(rows, [classic], 8)
    // Cross both column parities and the wrapping edge on each row.
    rows.fill(0)
    rows[y] = (1 << (n - 1)) | 3
    checkSweep(rows, [classic], 8)
  }
}
for (let n = 4; n <= 32; n++) {
  const seam = new Uint32Array(n)
  seam[n - 1] = (1 << (n - 1)) | 3
  checkSweep(seam, [classic, 0, 1, 2, 170, 34, 131073, 262143], 16)
  const seed = Uint32Array.from({ length: n }, () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
    return rng >>> (32 - n)
  })
  checkSweep(
    seed,
    Array.from({ length: 256 }, (_, i) => (i * 7919) & 262143),
    32
  )
}
console.log('SIMD parity passed for all board sizes')
if (process.argv.includes('--full')) {
  let state = 42
  const seed = Uint32Array.from({ length: 24 }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state >>> 8
  })
  checkSweep(seed, Array(262144).keys(), 128)
  console.log('Full default sweep parity passed')
}

// A horizontal blinker crosses both the word boundary and the wrapping edge.
for (const n of [33, 64, 128]) {
  const wide = life(n),
    a = Array(n).fill(0n),
    b = a.slice()
  a[0] = (1n << BigInt(n - 1)) | 3n
  wide.setRule(classic)
  wide.step(a, b)
  assert.deepEqual(
    b,
    Array.from({ length: n }, (_, i) => (i < 2 || i === n - 1 ? 1n : 0n))
  )
  assert.equal(wide.classify(a, classic, 10)[0], 3)
}

// Verify partial last words, seam crossing, full generations and cycle detection.
const wideEngine = require('./engine.js').wideEngine
for (const n of [33, 47, 64, 127, 128, 129, 257, 2048]) {
  const run = wideEngine(wasm, n),
    js = life(n)
  const seed = Array.from({ length: n }, () => {
    let row = 0n
    for (let x = 0; x < n; x += 32) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
      row = (row << 32n) | BigInt(rng)
    }
    return BigInt.asUintN(n, row)
  })
  const player = run.playback((data) => data.length)
  player.load(seed)
  let current = seed.slice(),
    scratch = seed.slice()
  for (const [r, steps] of [
    [classic, 1],
    [classic, 4],
    [170, 3],
    [classic, 2]
  ]) {
    player.advance(r, steps)
    js.setRule(r)
    for (let i = 0; i < steps; i++) {
      js.step(current, scratch)
      ;[current, scratch] = [scratch, current]
    }
    player.read(scratch)
    assert.deepEqual(scratch, current)
    assert.equal(player.draw(), n * Math.ceil(n / 32))
  }
  for (const rule of [classic, 0, 1, 170, 262143, 98765]) {
    const out = seed.slice(),
      limit = n === 2048 ? 2 : 7
    run(seed, rule, limit, out)
    let a = seed.slice(),
      b = a.slice()
    js.setRule(rule)
    for (let i = 0; i < limit; i++) {
      js.step(a, b)
      ;[a, b] = [b, a]
    }
    assert.deepEqual(out, a)
    const [kind, t] = js.classify(seed, rule, limit)
    assert.equal(run(seed, rule, limit), t * 8 + kind)
  }
}
console.log('Wide WebAssembly matches JS through 2048')
