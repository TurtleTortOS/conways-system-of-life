const assert = require('node:assert/strict')
const fs = require('node:fs')
const bytes = fs.readFileSync(__dirname + '/sweep.js', 'utf8').match(/"([^"]+)"/)[1]
const mod = new WebAssembly.Module(Buffer.from(bytes, 'base64'))

function make(n, fill) {
  const W = new WebAssembly.Instance(mod).exports
  const stride = n / 32,
    len = n * stride,
    bytes = len * 4
  const base = W.memory.grow(Math.ceil((bytes * 4 + 1024) / 65536)) * 65536
  const p = [base, base + bytes, base + 2 * bytes, base + 3 * bytes]
  const init = fill(stride, len)
  for (const x of p) new Uint32Array(W.memory.buffer, x, len).set(init)
  W.resetTiles()
  let src = p[0],
    dst = p[1],
    rs = p[2],
    rd = p[3]
  const total = (n * stride) / 4
  return {
    step(t) {
      const count = W.sparseStep(n, src, dst)
      W.metaStep(n, rs, rd)
      const out = new Uint32Array(W.memory.buffer, dst, len)
      const exp = new Uint32Array(W.memory.buffer, rd, len)
      for (let i = 0; i < len; i++)
        if (out[i] !== exp[i]) throw Error(`mismatch n=${n} step=${t} word=${i}`)
      ;[src, dst] = [dst, src]
      ;[rs, rd] = [rd, rs]
      return count
    },
    total,
    W,
    p,
    len,
    src: () => src,
    dst: () => dst,
    rs: () => rs
  }
}

function gliders(n, stride, spots) {
  const row = new Uint32Array(n * stride)
  const set = (x, y) => {
    x = ((x % n) + n) % n
    y = ((y % n) + n) % n
    row[y * stride + (x >> 5)] |= 1 << (x & 31)
  }
  for (const [x, y] of spots)
    for (const [dx, dy] of [
      [1, 0],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2]
    ])
      set(x + dx, y + dy)
  return row
}

// Gliders crossing torus seams, strip boundaries, and partial bitset words.
for (const n of [128, 640, 4224, 8320]) {
  const stride = n / 32
  const t = make(n, () =>
    gliders(n, stride, [
      [127, n - 1],
      [4093, n - 2],
      [n - 128, 3]
    ])
  )
  assert.equal(t.step(0), t.total)
  for (let g = 1; g < 16; g++) assert.ok(t.step(g) < t.total)
}

// Random dense boards exercise dense bypass and sparse probes.
for (const n of [128, 256]) {
  let s = 7
  const t = make(n, (stride, len) => {
    const a = new Uint32Array(len)
    for (let i = 0; i < len; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      a[i] = s
    }
    return a
  })
  assert.equal(t.step(0), t.total)
  for (let g = 1; g < 40; g++) t.step(g)
}

// After bypass, recheck every row, even the originally idle bottom band.
{
  const t = make(128, (stride, len) => new Uint32Array(len).fill(0xffffffff, 0, 88 * stride))
  for (let g = 0; g <= 17; g++) assert.equal(t.step(g), t.total, 'probe at ' + g)
}

// All-live board dies at generation one; dense bypass probes and then skips.
{
  const t = make(128, (stride, len) => new Uint32Array(len).fill(0xffffffff))
  for (let g = 0; g < 20; g++) assert.equal(t.step(g), g <= 17 ? t.total : 0)
}

// Large sparse board skips heavily, then reset after an edit rewrites all.
{
  const n = 8192,
    stride = n / 32
  let s = 99
  const t = make(n, () => {
    const a = new Uint32Array(n * stride)
    for (let i = 0; i < a.length; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      if ((s & 1023) === 0) a[i] = s
    }
    return a
  })
  assert.equal(t.step(0), t.total)
  for (let g = 1; g < 12; g++) assert.ok(t.step(g) < t.total)

  // Edit current source, corrupt the next ping-pong destination, then reset.
  const curSrc = t.src(),
    curRs = t.rs()
  const src = new Uint32Array(t.W.memory.buffer, curSrc, t.len)
  for (let i = 0; i < src.length; i += 4096) src[i] ^= 0x01010101
  new Uint32Array(t.W.memory.buffer, curRs, t.len).set(src)
  new Uint32Array(t.W.memory.buffer, t.dst(), t.len).fill(0xdeadbeef)
  t.W.resetTiles()
  assert.equal(t.step(0), t.total)
  for (let g = 1; g < 8; g++) assert.ok(t.step(g) < t.total)
}

console.log('sparse adaptive kernel tests passed')
