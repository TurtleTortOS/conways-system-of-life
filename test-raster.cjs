const assert = require('node:assert/strict')
const rasterBoard = require('./raster.js')

const BG = 0xff101308,
  LIVE = 0xff79f8b9

// Brute forward oracle matching the meta.js projection semantics.
function reference(words, n, period, view) {
  const { x, y, size, width, height } = view
  const scale = size / n
  const stride = Math.ceil(period / 32)
  const out = new Uint32Array(width * height)
  out.fill(BG)
  const left = Math.max(0, Math.floor(-x / scale))
  const right = Math.min(n, Math.ceil((width - x) / scale))
  const top = Math.max(0, Math.floor(-y / scale))
  const bottom = Math.min(n, Math.ceil((height - y) / scale))
  for (let row = top; row < bottom; row++) {
    const py = Math.max(0, Math.floor(y + row * scale))
    const endY = Math.min(height, Math.max(py + 1, Math.floor(y + (row + 1) * scale)))
    if (py >= height || endY <= 0) continue
    const base = (row % period) * stride
    for (let col = left; col < right; col++) {
      const tx = col % period
      if (!((words[base + (tx >>> 5)] >>> (tx & 31)) & 1)) continue
      const px = Math.floor(x + col * scale)
      const endX = Math.min(width, Math.max(px + 1, Math.floor(x + (col + 1) * scale)))
      if (endX <= 0 || px >= width) continue
      if (scale <= 1) {
        if (px >= 0 && py >= 0 && py < height) out[py * width + px] = LIVE
      } else {
        const sx = Math.max(0, px)
        if (sx < endX)
          for (let k = py; k < endY; k++) out.fill(LIVE, k * width + sx, k * width + endX)
      }
    }
  }
  return out
}

function setBit(words, stride, x, y) {
  words[y * stride + (x >>> 5)] |= (1 << (x & 31)) >>> 0
}

function randomSeed(seed) {
  let s = seed >>> 0
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0)
}

// 1. Serialization: no closure or module references required.
const evalFn = new Function('return (' + rasterBoard.toString() + ')')()
const tiny = new Uint32Array([1 | (1 << 1), 0, 0, 0])
{
  // n=2 period=2, first row bits 0 and 1 set
  const v = { x: 0, y: 0, size: 20, width: 40, height: 20 }
  assert.deepEqual(evalFn(tiny, 2, 2, v), rasterBoard(tiny, 2, 2, v))
}

// 2. Randomized small direct and periodic comparisons against tick-exact oracle.
for (const [n, period, seed] of [
  [12, 12, 1],
  [19, 19, 2],
  [15, 5, 3],
  [24, 8, 4],
  [17, 17, 5]
]) {
  const stride = Math.ceil(period / 32)
  const rnd = randomSeed(seed)
  const words = new Uint32Array(period * stride)
  for (let y = 0; y < period; y++)
    for (let x = 0; x < period; x++) {
      if (rnd() % 5 === 0) setBit(words, stride, x, y)
    }
  const views = [
    { x: 0, y: 0, size: 5, width: 13, height: 11 },
    { x: -3.3, y: -2.7, size: 4, width: 9, height: 8 },
    { x: 2.1, y: 3.4, size: 17, width: 20, height: 16 },
    { x: -1.5, y: 1.25, size: 2.5, width: 7, height: 6 },
    { x: 5, y: 5, size: 100, width: 23, height: 19 },
    { x: -0.2, y: -0.2, size: 10, width: 12, height: 10 }
  ]
  for (let k = 0; k < 25; k++) {
    const v = views[k % views.length]
    const got = rasterBoard(words, n, period, v)
    const exp = reference(words, n, period, v)
    assert.deepEqual(got, exp, `random case n=${n} period=${period} view=${JSON.stringify(v)}`)
  }
}

// 3. Irregular direct widths, including padding bits set beyond period.
{
  const n = 2049,
    stride = Math.ceil(n / 32)
  const words = new Uint32Array(n * stride)
  // Set liveness at boundaries and also seed padding bits that must be ignored.
  for (let y = 0; y < n; y++) {
    if (n % 32) words[y * stride + stride - 1] = 0xffffffff & ~1 // huge padding garbage
  }
  const cells = [
    [0, 0],
    [2048, 0],
    [2047, 2047],
    [2048, 2048],
    [100, 2000],
    [2000, 100]
  ]
  for (const [x, y] of cells) setBit(words, stride, x, y)
  const views = [
    { x: 0, y: 0, size: 2049 * 2, width: 60, height: 40 }, // zoomed in 2x
    { x: -2048, y: -2048, size: 4098, width: 50, height: 50 }, // zoomed in offset
    { x: 0, y: 0, size: 2049, width: 80, height: 70 }, // zoomed out slightly
    { x: 0, y: 0, size: 300, width: 80, height: 70 } // far out
  ]
  for (const v of views) {
    assert.deepEqual(rasterBoard(words, n, n, v), reference(words, n, n, v), JSON.stringify(v))
  }
}

// 4. Direct sparse and dense low-zoom paths, plus emptiness.
{
  const n = 4099,
    stride = Math.ceil(n / 32)
  const words = new Uint32Array(n * stride)
  setBit(words, stride, 3, 5)
  setBit(words, stride, 4098, 4098)
  const v = { x: 0, y: 0, size: 200, width: 100, height: 80 }
  assert.deepEqual(rasterBoard(words, n, n, v), reference(words, n, n, v))
  // Dense direct board should early-exit, not scan every bit.
  const dense = new Uint32Array(n * stride)
  dense.fill(0xffffffff)
  const t0 = performance.now()
  const out = rasterBoard(dense, n, n, v)
  const dt = performance.now() - t0
  assert.ok(
    out.every((p, i) => {
      const px = i % v.width,
        py = Math.floor(i / v.width)
      const inside = px >= 0 && px <= 199 && py >= 0 && py <= 199 && px < v.width && py < v.height
      return p === (inside ? LIVE : BG)
    })
  )
  assert.ok(dt < 1000, `dense direct low zoom took ${dt}ms`)
}

// 5. Sparse single-cell periodic tile repeated across a huge board.
{
  const p = 2048,
    stride = p / 32,
    n = 65536
  const words = new Uint32Array(p * stride)
  setBit(words, stride, 100, 200)
  const v = { x: 0, y: 0, size: 300, width: 320, height: 240 }
  const t0 = performance.now()
  const out = rasterBoard(words, n, p, v)
  const dt = performance.now() - t0
  const exp = reference(words, n, p, v)
  assert.deepEqual(out, exp)
  assert.ok(dt < 1000, `sparse periodic low zoom took ${dt}ms`)
  // Verify sparse tile produced visible live pixels at repeated locations.
  assert.ok(out.includes(LIVE), 'sparse tile must not be missed')
}

// 6. Dense periodic tile on a huge torus must stay bounded.
{
  const p = 2048,
    stride = p / 32,
    n = 65536
  const words = new Uint32Array(p * stride)
  words.fill(0xffffffff)
  const v = { x: 0, y: 0, size: 300, width: 320, height: 240 }
  const t0 = performance.now()
  const out = rasterBoard(words, n, p, v)
  const dt = performance.now() - t0
  for (let py = 0; py < v.height; py++)
    for (let px = 0; px < v.width; px++) {
      const inside = px < 300 && py < 300
      assert.equal(out[py * v.width + px], inside ? LIVE : BG, `pixel ${px},${py}`)
    }
  assert.ok(dt < 1000, `dense periodic low zoom took ${dt}ms`)
}

// 7. Periodic OTCA-scale tile matches oracle at moderate n including seams.
{
  const p = 2048,
    stride = 64,
    n = 8192
  const src = new Uint32Array(p * stride)
  const rnd = randomSeed(77)
  for (let i = 0; i < 6000; i++) setBit(src, stride, rnd() % p, rnd() % p)
  const views = [
    { x: 0, y: 0, size: 8192, width: 90, height: 70 },
    { x: -1234.5, y: -987.25, size: 8192, width: 120, height: 100 },
    { x: 0, y: 0, size: 8192 * 8, width: 80, height: 60 },
    { x: -100, y: 50, size: 4096, width: 110, height: 90 }
  ]
  for (const v of views) {
    assert.deepEqual(rasterBoard(src, n, p, v), reference(src, n, p, v), JSON.stringify(v))
  }
}

// 8. Fast periodic oracle for large n: enumerate tile live cells x repetitions.
//    Validated against the per-cell reference at n=8192 below, then used at 32768.
function referencePeriodic(words, n, period, view) {
  const { x, y, size, width, height } = view
  const scale = size / n
  const stride = Math.ceil(period / 32)
  const out = new Uint32Array(width * height)
  out.fill(BG)
  const left = Math.max(0, Math.floor(-x / scale))
  const right = Math.min(n, Math.ceil((width - x) / scale))
  const top = Math.max(0, Math.floor(-y / scale))
  const bottom = Math.min(n, Math.ceil((height - y) / scale))
  const reps = n / period
  for (let ty = 0; ty < period; ty++) {
    const base = ty * stride
    for (let wi = 0; wi < stride; wi++) {
      let word = words[base + wi]
      while (word) {
        const tx = (wi << 5) + (31 - Math.clz32(word & -word))
        word &= word - 1
        for (let ky = 0; ky < reps; ky++) {
          const row = ty + ky * period
          if (row < top || row >= bottom) continue
          const py = Math.max(0, Math.floor(y + row * scale))
          if (py >= height) continue
          for (let kx = 0; kx < reps; kx++) {
            const col = tx + kx * period
            if (col < left || col >= right) continue
            const px = Math.floor(x + col * scale)
            if (px >= 0 && px < width) out[py * width + px] = LIVE
          }
        }
      }
    }
  }
  return out
}

function sparseWords(period, liveCells, seed) {
  const stride = Math.ceil(period / 32)
  const words = new Uint32Array(period * stride)
  let i = seed >>> 0 || 1
  for (let placed = 0; placed < liveCells; placed++) {
    i = (i + 1) >>> 0
    const h = (Math.imul(i, 2654435761) ^ Math.imul(i, 40503)) >>> 0
    const x = (h >>> 7) % period,
      y = ((h >>> 20) ^ h) % period
    words[y * stride + (x >>> 5)] |= (1 << (x & 31)) >>> 0
  }
  return words
}

// 9. Large sparse OTCA boards (period 2048) zoomed out, n=8192 and n=32768.
{
  const p = 2048
  const tiles = [
    ['sparse 2k', sparseWords(p, 2000, 11)],
    ['sparse 64', sparseWords(p, 64, 12)],
    ['moderate 20k', sparseWords(p, 20000, 13)],
    ['dense-ish 66k', sparseWords(p, 66000, 14)]
  ]
  const views = [
    { x: 0, y: 0, size: 720, width: 1280, height: 720 },
    { x: 0, y: 0, size: 1080, width: 1920, height: 1080 },
    { x: 0, y: 0, size: 300, width: 320, height: 240 },
    { x: -400.5, y: 211.25, size: 720, width: 1280, height: 720 },
    { x: 33.7, y: -1200.9, size: 500, width: 640, height: 480 }
  ]
  for (const [name, words] of tiles) {
    for (const n of [8192, 32768]) {
      for (const v of views) {
        const got = rasterBoard(words, n, p, v)
        const exp = referencePeriodic(words, n, p, v)
        assert.deepEqual(got, exp, `${name} n=${n} view=${JSON.stringify(v)}`)
      }
    }
  }
  // Cross-validate the fast oracle against the per-cell reference at n=8192.
  for (const [, words] of tiles) {
    for (const v of views) {
      assert.deepEqual(
        referencePeriodic(words, 8192, p, v),
        reference(words, 8192, p, v),
        `oracle mismatch view=${JSON.stringify(v)}`
      )
    }
  }
  // Direct per-cell reference checks at n=8192 for a couple of views.
  for (const v of [views[0], views[3]]) {
    assert.deepEqual(
      rasterBoard(tiles[0][1], 8192, p, v),
      reference(tiles[0][1], 8192, p, v),
      JSON.stringify(v)
    )
  }
}

// 10. Fuzz: random sparse tiles across the strategy threshold, random views.
{
  const p = 2048
  for (let seed = 20; seed < 30; seed++) {
    const words = sparseWords(p, 1 + ((seed * 977) % 70000), seed)
    const n = seed % 2 ? 8192 : 32768
    const rnd = randomSeed(seed * 31 + 7)
    for (let k = 0; k < 6; k++) {
      const size = 120 + (rnd() % 1000)
      const v = {
        x: (rnd() % 2000) - 1000,
        y: (rnd() % 2000) - 1000,
        size,
        width: 200 + (rnd() % 900),
        height: 150 + (rnd() % 700)
      }
      assert.deepEqual(
        rasterBoard(words, n, p, v),
        referencePeriodic(words, n, p, v),
        `fuzz seed=${seed} view=${JSON.stringify(v)}`
      )
    }
  }
}

console.log('rasterBoard tests passed')
