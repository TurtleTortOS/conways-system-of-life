const assert = require('node:assert/strict')
const hashLife = require('./large.js')
const bytes = Buffer.from(
  require('fs')
    .readFileSync(__dirname + '/sweep.js', 'utf8')
    .match(/"([^"]+)"/)[1],
  'base64'
)
const w = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
const view = (i) => new Uint32Array(w.memory.buffer, w.wideBuffer(i), 2048 * 64)
let state = 42
for (const n of [256, 384, 512, 2048]) {
  const stride = n / 32
  const random = Uint32Array.from(
    { length: n * stride },
    () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  )
  const sparse = new Uint32Array(random.length)
  for (const y of [0, 31, 63, n / 2 - 1, n - 1]) {
    sparse[y * stride] = 3
    sparse[y * stride + stride - 1] = 0x80000000
    sparse[y * stride + 4] = 7
  }
  for (const src of [sparse, random]) {
    for (const steps of [1, 7, 32, 64]) {
      view(0).set(src)
      w.wideRun(n, 6152, steps, 0)
      const expected = view(steps & 1).slice(0, src.length)
      for (const adaptive of [0, 1]) {
        const result = new Uint32Array(src.length)
        let skipped = 0
        for (let start = 0; start < n; start += 93) {
          const height = Math.min(93, n - start)
          for (let y = -steps; y < height + steps; y++) {
            const row = (start + y + n) % n
            view(0).set(src.subarray(row * stride, (row + 1) * stride), (y + steps) * stride)
          }
          skipped += w.bandRun(n, height + 2 * steps, steps, adaptive)
          result.set(
            view(steps & 1).subarray(steps * stride, (height + steps) * stride),
            start * stride
          )
        }
        assert.ok(
          result.every((v, i) => v === expected[i]),
          [n, steps, adaptive].join()
        )
        if (n === 2048 && src === sparse && adaptive && steps === 64) assert.ok(skipped > 0)
      }
      if (n === 256 && (src === sparse || steps <= 7)) {
        const hash = hashLife()
        assert.deepEqual(hash(src.slice(), n, steps), expected)
        assert.deepEqual(hash(src.slice(), n, steps), expected)
      }
    }
  }
}
console.log('Blocked, sparse and HashLife kernels match toroidal SIMD')

// Independent cell-by-cell toroidal oracle, used only for small targeted cases.
function torusLife(src, n, height, steps) {
  const stride = n / 32
  let a = new Uint8Array(n * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < n; x++) a[y * n + x] = (src[y * stride + (x >> 5)] >>> (x & 31)) & 1
  const xm = new Uint16Array(n),
    xp = new Uint16Array(n)
  for (let x = 0; x < n; x++) {
    xm[x] = (x + n - 1) % n
    xp[x] = (x + 1) % n
  }
  let b = new Uint8Array(n * height)
  for (let t = 0; t < steps; t++) {
    b.fill(0)
    for (let y = 0; y < height; y++) {
      const ym = (y + height - 1) % height,
        yp = (y + 1) % height
      const yo = y * n,
        ymo = ym * n,
        ypo = yp * n
      for (let x = 0; x < n; x++) {
        const count =
          a[ymo + xm[x]] +
          a[ymo + x] +
          a[ymo + xp[x]] +
          a[yo + xm[x]] +
          a[yo + xp[x]] +
          a[ypo + xm[x]] +
          a[ypo + x] +
          a[ypo + xp[x]]
        if (count === 3 || (count === 2 && a[yo + x])) b[yo + x] = 1
      }
    }
    const tmp = a
    a = b
    b = tmp
  }
  const out = new Uint32Array(stride * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < n; x++) if (a[y * n + x]) out[y * stride + (x >> 5)] |= 1 << (x & 31)
  return out
}

function placeCell(data, n, height, x, y) {
  x = ((x % n) + n) % n
  y = ((y % height) + height) % height
  data[y * (n / 32) + (x >> 5)] |= 1 << (x & 31)
}
function placeGlider(data, n, height, x, y) {
  for (const [dx, dy] of [
    [1, 0],
    [2, 1],
    [0, 2],
    [1, 2],
    [2, 2]
  ])
    placeCell(data, n, height, x + dx, y + dy)
}
function checkBand(src, n, height, steps, adaptive, expectSkip) {
  const stride = n / 32
  view(0).fill(0)
  view(1).fill(0)
  view(0).set(src)
  const skipped = w.bandRun(n, height, steps, adaptive)
  const out = view(steps & 1).slice(0, height * stride)
  const expected = torusLife(src, n, height, steps)
  for (let y = steps; y < height - steps; y++) {
    for (let x = 0; x < stride; x++) {
      assert.equal(
        out[y * stride + x],
        expected[y * stride + x],
        ['band', n, height, steps, adaptive, y, x].join()
      )
    }
  }
  if (expectSkip) assert.ok(skipped > 0, ['skipped', n, height, steps].join())
}

// For an empty band, only the first generation is evaluated. The
// remaining 6 generations drop two border rows per step.
view(0).fill(0)
view(1).fill(0)
assert.equal(w.bandRun(384, 71, 7, 1), 384 * (67 + 65 + 63 + 61 + 59 + 57))

// Temporal blocking bounds: height=2*steps rejects; height=2*steps+1 is the
// minimal valid band, exits the first 32-row block window near the end and has
// a partial final block. Width 384 exercises three wrapped 128-cell strips.
assert.equal(w.bandRun(128, 64, 32, 0), 0)
{
  const n = 128,
    height = 67,
    steps = 33,
    stride = n / 32
  let state = 7
  const dense = new Uint32Array(height * stride)
  for (let i = 0; i < dense.length; i++)
    dense[i] = state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  for (const adaptive of [0, 1]) checkBand(dense, n, height, steps, adaptive)
}
{
  const n = 384,
    height = 100,
    steps = 10,
    stride = n / 32
  const src = new Uint32Array(height * stride)
  for (const [x, y] of [
    [0, 30],
    [380, 60]
  ])
    placeGlider(src, n, height, x, y)
  for (const adaptive of [0, 1]) checkBand(src, n, height, steps, adaptive, adaptive === 1)
}

// Adaptive sparse transitions: gliders cross each tested strip/block boundary
// on the final step, including a strip wrap across the horizontal torus seam.
// Strip 4 never changes, so adaptive skipping must leave it alone.
{
  const n = 1024,
    height = 97,
    steps = 16,
    stride = n / 32
  const src = new Uint32Array(height * stride)
  for (const [x, y] of [
    [122, 28],
    [378, 60],
    [762, 28],
    [1018, 60]
  ])
    placeGlider(src, n, height, x, y)
  for (const adaptive of [0, 1]) checkBand(src, n, height, steps, adaptive, adaptive === 1)
}

// HashLife glider translated by 2*256+1 cells: over two full torus wraps,
// requiring repeated maximal toroidal jumps far beyond one wrap.
{
  const n = 256,
    k = 2 * n + 1,
    steps = 4 * k
  const src = new Uint32Array((n * n) / 32)
  placeGlider(src, n, n, 3, 4)
  const expected = new Uint32Array((n * n) / 32)
  placeGlider(expected, n, n, 3 + k, 4 + k)
  const hash = hashLife()
  assert.deepEqual(hash(src.slice(), n, steps), expected)
}
console.log('Targeted temporal boundary, adaptive transition and wrapped glider checks passed')
