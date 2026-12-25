// Differential coverage for directStep on non-128-aligned widths: the SIMD
// interior plus exact scalar seam strips must match the wide kernel exactly.
// Usage: node test-odd.cjs [wasmFile]   (default: module embedded in sweep.js)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const bytes = process.argv[2]
  ? fs.readFileSync(process.argv[2])
  : Buffer.from(fs.readFileSync(__dirname + '/sweep.js', 'utf8').match(/"([^"]+)"/)[1], 'base64')
const w = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports

function lcg(seed) {
  let s = seed
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0)
}

function packed(n, rand) {
  const stride = (n + 31) >> 5,
    last = (n - 1) & 31,
    cells = new Uint32Array(n * stride)
  for (let i = 0; i < cells.length; i++) cells[i] = rand()
  for (let y = 0; y < n; y++) cells[y * stride + stride - 1] &= ~0 >>> (31 - last)
  return cells
}
function glider(words, n, stride, x, y) {
  for (const [dx, dy] of [
    [1, 0],
    [2, 1],
    [0, 2],
    [1, 2],
    [2, 2]
  ]) {
    const col = (((x + dx) % n) + n) % n,
      row = (((y + dy) % n) + n) % n
    words[row * stride + (col >>> 5)] |= 1 << (col & 31)
  }
}
// Independent cell-by-cell toroidal oracle for arbitrary rules.
function torusStep(src, n, stride, rule) {
  const out = new Uint32Array(n * stride)
  const cell = (y, x) => (src[y * stride + (x >> 5)] >>> (x & 31)) & 1
  for (let y = 0; y < n; y++) {
    const ym = (y + n - 1) % n,
      yp = (y + 1) % n
    for (let x = 0; x < n; x++) {
      const xm = (x + n - 1) % n,
        xp = (x + 1) % n
      const count =
        cell(ym, xm) +
        cell(ym, x) +
        cell(ym, xp) +
        cell(y, xm) +
        cell(y, xp) +
        cell(yp, xm) +
        cell(yp, x) +
        cell(yp, xp)
      const bit = count + 9 * cell(y, x)
      if ((rule >>> bit) & 1) out[y * stride + (x >> 5)] |= 1 << (x & 31)
    }
  }
  return out
}

// Unaligned widths exercise the SIMD-interior/scalar-seam path (n>=1024),
// small widths keep the scalar fallback, aligned widths keep the dense path.
for (const n of [129, 255, 257, 383, 511, 1000, 1025, 2047, 2048]) {
  const stride = (n + 31) >> 5,
    bytes = stride * n * 4
  const start = w.memory.grow(Math.ceil((2 * bytes) / 65536)) * 65536
  const planes = [0, 1].map((i) => new Uint32Array(w.memory.buffer, start + bytes * i, bytes / 4))
  const view = (i) => new Uint32Array(w.memory.buffer, w.wideBuffer(i), 2048 * 64)
  const rand = lcg(n * 7919 + 13)
  const seed = packed(n, rand)
  if (n > 128) {
    glider(seed, n, stride, 0, 0) // crosses the left and top seams
    glider(seed, n, stride, n - 2, n - 2) // crosses the right/bottom tail seam
    glider(seed, n, stride, n - 3, 5)
  }
  for (const rule of [6152, 170, 98765]) {
    for (const steps of [1, 3, 8]) {
      view(0).fill(0)
      view(1).fill(0)
      view(0).set(seed)
      w.wideRun(n, rule, steps, 0)
      const expected = view(steps & 1).slice(0, seed.length)
      planes[0].set(seed)
      for (let t = 1; t <= steps; t++)
        w.directStep(n, rule, planes[(t - 1) & 1].byteOffset, planes[t & 1].byteOffset)
      assert.deepEqual(planes[steps & 1], expected, [n, rule, steps].join())
    }
  }
  // Pure-JS oracle on short runs, including the general-rule fallback.
  if (n <= 511) {
    for (const rule of [6152, 170, 98765, 262143]) {
      let ref = seed.slice()
      planes[0].set(seed)
      for (let t = 1; t <= 3; t++) {
        w.directStep(n, rule, planes[(t - 1) & 1].byteOffset, planes[t & 1].byteOffset)
        ref = torusStep(ref, n, stride, rule)
        assert.deepEqual(planes[t & 1], ref, [n, rule, t, 'oracle'].join())
      }
    }
  }
  // Bits above the board width must stay zero in the tail word.
  const last = (n - 1) & 31,
    mask = ~0 >>> (31 - last)
  for (let y = 0; y < n; y++) assert.equal(planes[0][y * stride + stride - 1] & ~mask, 0)
}
console.log('Odd-width directStep matches wide kernel and torus oracle')
