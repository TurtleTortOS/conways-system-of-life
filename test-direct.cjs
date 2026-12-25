// Check an odd width and both SIMD paths with a glider crossing both seams.
const assert = require('node:assert/strict')
const js = require('node:fs').readFileSync(__dirname + '/sweep.js', 'utf8')
const kernel = new WebAssembly.Module(Buffer.from(js.match(/"([^"]+)"/)[1], 'base64'))
for (const n of [2049, 2176, 8192]) {
  const w = new WebAssembly.Instance(kernel).exports
  const stride = Math.ceil(n / 32),
    bytes = stride * n * 4
  const start = w.memory.grow(Math.ceil((2 * bytes) / 65536)) * 65536
  const planes = [0, 1].map((i) => new Uint32Array(w.memory.buffer, start + bytes * i, bytes / 4))
  function glider(shift) {
    const words = new Uint32Array(n * stride)
    for (const [x, y] of [
      [1, 0],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2]
    ]) {
      const col = (n - 2 + x + shift) % n,
        row = (n - 2 + y + shift) % n
      words[row * stride + (col >>> 5)] |= 1 << (col & 31)
    }
    return words
  }
  planes[0].set(glider(0))
  for (let i = 0; i < 4; i++)
    w.directStep(n, 6152, planes[i % 2].byteOffset, planes[1 - (i % 2)].byteOffset)
  assert.deepEqual(planes[0], glider(1))
  if (n === 2049) {
    planes[0].fill(0)
    w.directStep(n, 1, start, start + bytes)
    assert.ok(planes[1].every((v, i) => v === (i % stride === stride - 1 ? 1 : 0xffffffff)))
  }
}
console.log('Large direct torus and B0 tail checks passed')

// Each temporal tile needs a different number of intermediate rows. Check
// a full tile and a partial one across the vertical seam, word for word.
{
  const w = new WebAssembly.Instance(kernel).exports
  const n = 8192,
    stride = n / 32,
    rows = 776,
    bytes = n * stride * 4,
    bandBytes = (rows + 8) * stride * 4
  const base = w.memory.grow(Math.ceil((2 * bytes + 2 * bandBytes) / 65536)) * 65536
  const full = [0, 1].map((i) => new Uint32Array(w.memory.buffer, base + i * bytes, bytes / 4))
  const band = [0, 1].map(
    (i) => new Uint32Array(w.memory.buffer, base + 2 * bytes + i * bandBytes, bandBytes / 4)
  )
  let seed = 3277
  for (let i = 0; i < full[0].length; i++) full[0][i] = seed = Math.imul(seed, 1664525) + 1013904223
  let current = 0
  for (const steps of [1, 4, 3, 2, 4, 3, 1]) {
    const src = full[current],
      offset = 4 * stride
    band[0].set(src.subarray(-offset))
    band[0].set(src.subarray(0, (rows + 4) * stride), offset)
    const step = steps === 1 ? w.stripeStep : w.stripeBatch
    if (steps > 1) assert.ok(w.denseBudget() >= steps)
    step(n, rows, band[0].byteOffset + offset * 4, band[1].byteOffset + offset * 4, steps)
    for (let j = 0; j < steps; j++) {
      w.metaStep(n, full[current].byteOffset, full[1 - current].byteOffset)
      current = 1 - current
    }
    assert.deepEqual(band[1].subarray(offset, -offset), full[current].subarray(0, rows * stride))
  }
  console.log('Multi-tile temporal batches match dense generations')
}

// Check the widest stride without allocating an entire 1 GiB board.
// The reference advances one generation at a time, dropping one halo
// row on each side. Each step uses a fresh dirty mask.
{
  const n = 65536,
    rows = 136,
    stride = n / 32,
    halo = 12
  const bytes = (rows + 2 * halo) * stride * 4
  const w = new WebAssembly.Instance(kernel).exports
  const base = w.memory.grow(Math.ceil((4 * bytes) / 65536)) * 65536
  const [src, dst, a, b] = Array.from(
    { length: 4 },
    (_, i) => new Uint32Array(w.memory.buffer, base + i * bytes, bytes / 4)
  )
  let seed = 42
  for (let i = 0; i < src.length; i++) src[i] = seed = Math.imul(seed, 1664525) + 1013904223
  const at = (plane, y) => plane.byteOffset + y * stride * 4
  for (let steps = 2; steps <= halo; steps++) {
    w.resetTiles()
    w.stripeStep(n, rows, at(src, halo), at(dst, halo))
    assert.ok(w.denseBudget() >= steps)
    const checked = w.stripeBatch(n, rows, at(src, halo), at(dst, halo), steps)
    assert.equal(checked, (rows + steps - 1) * steps * (n / 128))
    a.set(src)
    let cur = a,
      next = b
    for (let k = steps - 1; k >= 0; k--) {
      w.resetTiles()
      w.stripeStep(n, rows + 2 * k, at(cur, halo - k), at(next, halo - k))
      ;[cur, next] = [next, cur]
    }
    assert.deepEqual(
      dst.subarray(halo * stride, -halo * stride),
      cur.subarray(halo * stride, -halo * stride)
    )
  }
  console.log('Maximum-width batches match independent single ticks')
}
