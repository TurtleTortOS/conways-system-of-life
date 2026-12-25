// Standalone, serializable board rasterizer for the large-board worker.
// colors match meta.js: 0xAABBGGRR little-endian RGBA
function rasterBoard(words, n, period, view) {
  const BG = 0xff101308
  const LIVE = 0xff79f8b9
  if (
    !Number.isInteger(n) ||
    n <= 0 ||
    !Number.isInteger(period) ||
    period <= 0 ||
    n % period !== 0
  )
    throw new RangeError('n and period must be positive and period must divide n')
  const width = Math.floor(view.width)
  const height = Math.floor(view.height)
  if (!(width > 0) || !(height > 0)) return new Uint32Array(0)
  const stride = Math.ceil(period / 32)
  const firstRow = view.firstRow || 0,
    lastRow = view.lastRow || period
  if (!words || words.length < (lastRow - firstRow) * stride)
    throw new RangeError('words is too small')
  // Keep projection in global coordinates so fractional zoom rounds the same
  // on both sides of a boundary. Allocate only the rows this worker paints.
  const startY = view.startY || 0,
    endPixel = view.endPixel || height
  const pixels = new Uint32Array(width * (endPixel - startY))
  pixels.fill(BG)
  const size = +view.size
  if (!(size > 0) || !Number.isFinite(size)) return pixels
  const x = +view.x,
    y = +view.y
  if (!Number.isFinite(x) || !Number.isFinite(y)) return pixels
  const scale = size / n

  function lowBit(v) {
    return 31 - Math.clz32(v & -v)
  }

  function popcount(v) {
    v = v - ((v >>> 1) & 0x55555555)
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
  }

  // Is any bit set in [x0, x0+len) of packed row arr[base...]?
  function segmentHas(arr, base, x0, len) {
    let wi = x0 >>> 5,
      bit = x0 & 31,
      left = len
    while (left > 0) {
      const take = Math.min(32 - bit, left)
      const mask = (0xffffffff >>> (32 - take)) << bit
      if (arr[base + wi] & mask) return true
      left -= take
      wi++
      bit = 0
    }
    return false
  }

  if (scale > 1) {
    // Zoomed in: draw exact cell rectangles from visible live cells.
    const c0 = Math.max(0, Math.floor(-x / scale))
    const c1 = Math.min(n, Math.ceil((width - x) / scale))
    const r0 = Math.max(firstRow, Math.floor(-y / scale))
    const r1 = Math.min(period === n ? lastRow : n, Math.ceil((height - y) / scale))
    if (c1 <= c0 || r1 <= r0) return pixels
    for (let r = r0; r < r1; r++) {
      const py = Math.max(0, Math.floor(y + r * scale))
      const endY = Math.min(height, Math.max(py + 1, Math.floor(y + (r + 1) * scale)))
      if (py >= height || endY <= 0) continue
      const base = ((r % period) - firstRow) * stride
      let c = c0
      while (c < c1) {
        const tx = c % period
        const bitStart = tx & 31
        const wi = tx >>> 5
        let avail = 32 - bitStart
        if (tx + avail > period) avail = period - tx
        if (c1 - c < avail) avail = c1 - c
        let word = (words[base + wi] >>> bitStart) & (0xffffffff >>> (32 - avail))
        while (word) {
          const col = c + lowBit(word)
          const px = Math.floor(x + col * scale)
          const endX = Math.min(width, Math.max(px + 1, Math.floor(x + (col + 1) * scale)))
          if (px < width && endX > 0) {
            const startX = px > 0 ? px : 0
            if (startX < endX) {
              for (let k = py; k < endY; k++) {
                pixels.fill(LIVE, (k - startY) * width + startX, (k - startY) * width + endX)
              }
            }
          }
          word &= word - 1
        }
        c += avail
      }
    }
    return pixels
  }

  // Zoomed out: each output pixel is the union of the cells that floor-map to it.
  function invStart(coord, origin) {
    let c = Math.ceil((coord - origin) / scale)
    // Correct floating-point noise against the exact forward mapping.
    while (origin + (c - 1) * scale >= coord) c--
    while (origin + c * scale < coord) c++
    return c
  }

  const px0 = Math.max(0, Math.floor(x))
  const px1 = Math.min(width - 1, Math.floor(x + size))
  const py0 = Math.max(startY, Math.floor(y))
  const py1 = Math.min(endPixel - 1, Math.floor(y + size))
  if (px1 < px0 || py1 < py0) return pixels

  const colStart = new Int32Array(px1 - px0 + 1)
  const colEnd = new Int32Array(px1 - px0 + 1)
  for (let px = px0; px <= px1; px++) {
    let a = invStart(px, x),
      b = invStart(px + 1, x)
    if (a < 0) a = 0
    else if (a > n) a = n
    if (b < 0) b = 0
    else if (b > n) b = n
    if (b < a) b = a
    colStart[px - px0] = a
    colEnd[px - px0] = b
  }
  const rowStart = new Int32Array(py1 - py0 + 1)
  const rowEnd = new Int32Array(py1 - py0 + 1)
  const visTop = Math.max(0, Math.floor(-y / scale))
  for (let py = py0; py <= py1; py++) {
    let a = invStart(py, y),
      b = invStart(py + 1, y)
    if (py === 0 && visTop < a) a = visTop // meta.js clamps negative top pixels to row 0
    if (a < 0) a = 0
    else if (a > n) a = n
    if (b < 0) b = 0
    else if (b > n) b = n
    if (b < a) b = a
    rowStart[py - py0] = Math.max(a, firstRow)
    rowEnd[py - py0] = period === n ? Math.min(b, lastRow) : b
  }

  if (period === n) {
    // Direct board: choose between a single sparse word scan and per-pixel early-exit.
    let r0 = n,
      r1 = 0,
      c0 = n,
      c1 = 0
    for (let i = 0; i < rowStart.length; i++) {
      if (rowEnd[i] > rowStart[i]) {
        if (rowStart[i] < r0) r0 = rowStart[i]
        if (rowEnd[i] > r1) r1 = rowEnd[i]
      }
    }
    for (let i = 0; i < colStart.length; i++) {
      if (colEnd[i] > colStart[i]) {
        if (colStart[i] < c0) c0 = colStart[i]
        if (colEnd[i] > c1) c1 = colEnd[i]
      }
    }
    if (r1 <= r0 || c1 <= c0) return pixels

    // Bounded density sample over the visible cell box (at most 16x16 words).
    const w0 = c0 >>> 5,
      w1 = (c1 - 1) >>> 5
    const nw = w1 - w0 + 1,
      nr = r1 - r0
    const sr = Math.min(16, nr),
      sw = Math.min(16, nw)
    let pop = 0
    for (let i = 0; i < sr; i++) {
      const row = r0 + Math.floor((i * nr + (nr >> 1)) / sr)
      const base = (row - firstRow) * stride
      for (let j = 0; j < sw; j++) {
        const wi = w0 + Math.floor((j * nw + (nw >> 1)) / sw)
        pop += popcount(words[base + wi])
      }
    }
    const density = pop / (sr * sw * 32)
    if (density <= 0.002) {
      // Sparse scan: walk visible words once, mark live cells; fall back if dense.
      const budget = 1 << 20
      let marked = 0,
        aborted = false
      outer: for (let row = r0; row < r1; row++) {
        let py = Math.floor(y + row * scale)
        if (py < 0) py = 0
        if (py >= height) continue
        const base = (row - firstRow) * stride
        const rowOff = (py - startY) * width
        for (let wi = w0; wi <= w1; wi++) {
          let word = words[base + wi]
          if (!word) continue
          if (wi === w0) word &= 0xffffffff << (c0 & 31)
          if (wi === w1 && c1 & 31) word &= 0xffffffff >>> (32 - (c1 & 31))
          while (word) {
            if (++marked > budget) {
              aborted = true
              break outer
            }
            const col = (wi << 5) + lowBit(word)
            const px = Math.floor(x + col * scale)
            if (px >= 0 && px < width) pixels[rowOff + px] = LIVE
            word &= word - 1
          }
        }
      }
      if (!aborted) return pixels
      pixels.fill(BG)
    }

    // Per-pixel exact rectangle query with early exit on dense boards.
    const rows = rowEnd.length,
      cols = colStart.length
    for (let j = 0; j < rows; j++) {
      const rs = rowStart[j],
        re = rowEnd[j]
      if (re <= rs) continue
      const rowOff = (py0 + j - startY) * width
      for (let i = 0; i < cols; i++) {
        const cs = colStart[i],
          ce = colEnd[i]
        if (ce <= cs) continue
        const cw0 = cs >>> 5,
          cw1 = (ce - 1) >>> 5
        const firstMask = 0xffffffff << (cs & 31)
        const lastBits = ce & 31
        const lastMask = lastBits ? 0xffffffff >>> (32 - lastBits) : 0xffffffff
        let hit = false
        if (cw0 === cw1) {
          const mask = firstMask & lastMask
          for (let row = rs; row < re; row++) {
            if (words[(row - firstRow) * stride + cw0] & mask) {
              hit = true
              break
            }
          }
        } else {
          for (let row = rs; row < re; row++) {
            const base = (row - firstRow) * stride
            if (words[base + cw0] & firstMask) {
              hit = true
              break
            }
            if (words[base + cw1] & lastMask) {
              hit = true
              break
            }
            let mid = false
            for (let wi = cw0 + 1; wi < cw1; wi++) {
              if (words[base + wi]) {
                mid = true
                break
              }
            }
            if (mid) {
              hit = true
              break
            }
          }
        }
        if (hit) pixels[rowOff + px0 + i] = LIVE
      }
    }
    return pixels
  }

  // Periodic tile (e.g. OTCA period 2048 repeated across a much larger board).
  // Summarize the tile once, then mark visible output pixels either by
  // scanning live tile cells (sparse) or by per-pixel rectangle queries.
  let tileAny = false
  const rowHas = new Uint8Array(period)
  const padBits = period & 31
  const lastWordMask = padBits ? 0xffffffff >>> (32 - padBits) : 0xffffffff
  let liveCount = 0
  for (let row = 0; row < period; row++) {
    const base = row * stride
    let any = 0
    for (let wi = 0; wi < stride; wi++) {
      let word = words[base + wi]
      if (wi === stride - 1) word &= lastWordMask
      if (word) {
        any = 1
        liveCount += popcount(word)
      }
    }
    if (any) {
      rowHas[row] = 1
      tileAny = true
    }
  }
  if (!tileAny) return pixels

  // Prefix sums over two copies of the row axis (toroidal ranges shorter than period).
  const rowPrefix = new Uint32Array(2 * period + 1)
  for (let i = 0; i < 2 * period; i++) rowPrefix[i + 1] = rowPrefix[i] + rowHas[i % period]
  const liveRows = []
  for (let i = 0; i < period; i++) if (rowHas[i]) liveRows.push(i)
  const rowTotal = rowPrefix[period]

  const rows = rowEnd.length,
    cols = colStart.length

  // Visible cell range, matching the forward mapping in the zoomed-in branch.
  const cLo = Math.max(0, Math.floor(-x / scale))
  const cHi = Math.min(n, Math.ceil((width - x) / scale))
  const rLo = Math.max(0, Math.floor(-y / scale))
  const rHi = Math.min(n, Math.ceil((height - y) / scale))

  // Sparse tiles: at scale <= 1 every live cell paints exactly one pixel, so
  // mark pixels straight from the tile's live cells instead of querying each
  // output pixel.
  const reps = n / period
  const repsX = Math.max(
    0,
    Math.min(reps, Math.ceil(cHi / period) - Math.max(0, Math.floor(cLo / period)))
  )
  const repsY = Math.max(
    0,
    Math.min(reps, Math.ceil(rHi / period) - Math.max(0, Math.floor(rLo / period)))
  )
  if (liveCount * repsX * repsY <= cols * rows * 6 && cHi > cLo && rHi > rLo) {
    for (let ty = 0; ty < period; ty++) {
      const base = ty * stride
      const ky0 = Math.max(0, Math.ceil((rLo - ty) / period))
      const kyEnd = Math.min(reps, Math.floor((rHi - 1 - ty) / period) + 1)
      for (let ky = ky0; ky < kyEnd; ky++) {
        const r = ty + ky * period
        let py = Math.floor(y + r * scale)
        if (py < 0) py = 0 // meta.js clamps negative top pixels to row 0
        if (py >= height) break // py is non-decreasing in ky
        const rowOff = py * width
        for (let wi = 0; wi < stride; wi++) {
          let word = words[base + wi]
          if (wi === stride - 1) word &= lastWordMask
          while (word) {
            const tx = (wi << 5) + lowBit(word)
            word &= word - 1
            const kx0 = Math.max(0, Math.ceil((cLo - tx) / period))
            const kxEnd = Math.min(reps, Math.floor((cHi - 1 - tx) / period) + 1)
            for (let kx = kx0; kx < kxEnd; kx++) {
              const px = Math.floor(x + (tx + kx * period) * scale)
              if (px >= 0 && px < width) pixels[rowOff + px] = LIVE
            }
          }
        }
      }
    }
    return pixels
  }

  // Dense tiles: per-pixel exact rectangle query. The live tile rows covered
  // by each output row are OR-ed into one union row, so each pixel reduces to
  // a one or two word test.
  const union = new Uint32Array(stride)
  for (let j = 0; j < rows; j++) {
    const rs = rowStart[j],
      re = rowEnd[j]
    if (re <= rs) continue
    const yOff = (py0 + j) * width
    const h = re - rs
    let rowLo, rowHi
    if (h >= period) {
      rowLo = 0
      rowHi = rowTotal
    } else {
      const y0 = rs % period
      rowLo = rowPrefix[y0]
      rowHi = rowPrefix[y0 + h]
    }
    if (rowHi === rowLo) continue
    union.fill(0)
    for (let k = rowLo; k < rowHi; k++) {
      const base = liveRows[k < rowTotal ? k : k - rowTotal] * stride
      for (let wi = 0; wi < stride; wi++) union[wi] |= words[base + wi]
    }
    if (padBits) union[stride - 1] &= lastWordMask
    for (let i = 0; i < cols; i++) {
      const cs = colStart[i],
        ce = colEnd[i]
      if (ce <= cs) continue
      const w = ce - cs
      if (w >= period) {
        pixels[yOff + px0 + i] = LIVE
        continue
      }
      const x0 = cs % period
      const first = Math.min(w, period - x0)
      if (segmentHas(union, 0, x0, first) || (first < w && segmentHas(union, 0, 0, w - first)))
        pixels[yOff + px0 + i] = LIVE
    }
  }
  return pixels
}

if (typeof module !== 'undefined' && module.exports) {
  rasterBoard.rasterBoard = rasterBoard
  module.exports = rasterBoard
}
