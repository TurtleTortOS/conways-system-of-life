// Base tiles share their five-cell overlapping borders. Wrap those cells
// inside the pitch once, then reuse two packed templates across the grid.
function metaTile(rle, rule) {
  const tile = new Uint32Array(2048 * 64)
  function set(x, y) {
    tile[(y & 2047) * 64 + ((x & 2047) >> 5)] |= 1 << (x & 31)
  }
  let x = -5,
    y = -5
  const body = rle.split('B3/S23')[1].replace(/\s/g, '')
  for (const [, digits, op] of body.matchAll(/(\d*)([bo$])/g)) {
    const count = Number(digits || 1)
    if (op === '$') {
      x = -5
      y += count
      continue
    }
    if (op === 'o') for (let k = 0; k < count; k++) set(x + k, y)
    x += count
  }
  // Golly metafier rule table, top to bottom from eight to zero.
  for (let i = 0; i < 9; i++) {
    const dy = [112, 102, 92, 66, 56, 46, 20, 10, 0][i]
    if (rule & (1 << i)) set(148, 1404 + dy)
    if (rule & (512 << i)) set(162, 1406 + dy)
  }
  return tile
}
function placeTiles(plane, tiles, source, first = 0, last = source.length * 2048) {
  const side = source.length
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const tile = tiles[(source[y] >>> x) & 1]
      for (let j = Math.max(0, first - y * 2048); j < Math.min(2048, last - y * 2048); j++)
        plane.set(tile.subarray(j * 64, j * 64 + 64), ((y * 2048 + j - first) * side + x) * 64)
    }
}
function metaWorker() {
  let w,
    planes,
    n,
    period,
    stride,
    current = 0,
    t = 0,
    dataSource,
    source,
    tiles,
    rule,
    seed,
    erase
  let firstRow,
    lastRow,
    band,
    storage,
    gpu = false,
    resident = false,
    checkpoint = 0
  function randomize(words) {
    let state = seed
    // Jump to the same LCG state as a single row-major initialization.
    let mul = 1664525,
      add = 1013904223
    for (let k = firstRow * stride; k; k >>>= 1) {
      if (k & 1) state = Math.imul(state, mul) + add
      add = Math.imul(add, mul + 1)
      mul = Math.imul(mul, mul)
    }
    for (let y = 0; y < lastRow - firstRow; y++) {
      const end = (y + 1) * stride
      for (let i = end - 1; i >= end - stride; i--)
        words[i] = state = Math.imul(state, 1664525) + 1013904223
      words[end - 1] &= 0xffffffff >>> ((32 - (n % 32)) % 32)
    }
  }
  function drawLine([x, y, u, v, first]) {
    const words = planes[current],
      len = Math.max(1, Math.abs(u - x), Math.abs(v - y))
    if (first && !band) erase = words[y * stride + (x >>> 5)] & (1 << (x & 31))
    for (let i = 0; i <= len; i++) {
      const col = Math.round(x + ((u - x) * i) / len),
        row = Math.round(y + ((v - y) * i) / len)
      if (row < firstRow || row >= lastRow) continue
      const j = (row - firstRow) * stride + (col >>> 5),
        mask = 1 << (col & 31)
      if (erase) words[j] &= ~mask
      else words[j] |= mask
    }
  }
  onmessage = async ({ data }) => {
    if (data.kernel) {
      dataSource = data.source
      source = data.source && tilePeriod(data.source)
      n = data.n
      period = source ? source.length * 2048 : n
      stride = Math.ceil(period / 32)
      rule = source ? 6152 : data.rule
      seed = data.seed
      if (source) tiles = data.rle.map((r) => metaTile(r, data.rule))
      w = new WebAssembly.Instance(data.kernel).exports
      gpu = !!data.gpu && typeof gpuRun === 'function'
      band = data.band
      firstRow = band?.first || 0
      lastRow = band?.last || period
      const bytes = (lastRow - firstRow + (band ? 24 : 0)) * stride * 4
      const start = w.memory.grow(Math.ceil((bytes * 2) / 65536)) * 65536
      storage = [0, 1].map((i) => new Uint32Array(w.memory.buffer, start + i * bytes, bytes / 4))
      planes = band ? storage.map((p) => p.subarray(12 * stride, -12 * stride)) : storage
    }
    if (data.kernel || data.reset) {
      resident = false
      current = t = checkpoint = 0
      if (data.reset === 'clear') planes[0].fill(0)
      else if (source) placeTiles(planes[0], tiles, source, firstRow, lastRow)
      else randomize(planes[0])
    }
    if (data.read) {
      const [x, y] = data.read
      postMessage(!!(planes[current][(y - firstRow) * stride + (x >>> 5)] & (1 << (x & 31))))
      return
    }
    // The CPU plane is a recovery checkpoint. Replay only uncheckpointed
    // ticks if the device disappears, before applying any pending brush input.
    function recover(error) {
      postMessage({ gpuError: String(error) })
      gpu = resident = false
      w.resetTiles()
      for (; checkpoint < t; checkpoint++) {
        w.directStep(period, rule, planes[current].byteOffset, planes[1 - current].byteOffset)
        current = 1 - current
      }
      w.resetTiles()
    }
    const changing = data.cellRule !== undefined && data.cellRule !== rule
    if (resident && (changing || data.lines.length || t - checkpoint >= 1024)) {
      try {
        planes[current].set(await gpuRun(null, period, rule, 0))
        checkpoint = t
        if (data.lines.length) resident = false
      } catch (error) {
        recover(error)
      }
    }
    if (changing) {
      rule = data.cellRule
      w.resetTiles()
    }
    // A brush stroke breaks translational symmetry. Materialize the current
    // periodic state once, before writing any individual cell.
    if (data.lines.length && period < n) {
      const tile = planes[current].slice(),
        pitch = n / 32,
        words = n * pitch
      const offset = storage[0].byteOffset
      w.memory.grow(Math.ceil((offset + words * 8 - w.memory.buffer.byteLength) / 65536))
      planes = storage = [0, 1].map(
        (i) => new Uint32Array(w.memory.buffer, offset + i * words * 4, words)
      )
      for (let y = 0; y < period; y++)
        planes[current].set(tile.subarray(y * stride, (y + 1) * stride), y * pitch)
      for (let x = stride; x < pitch; x += stride)
        for (let y = 0; y < period; y++)
          planes[current].copyWithin(y * pitch + x, y * pitch, y * pitch + stride)
      for (let y = period; y < n; y += period)
        planes[current].copyWithin(y * pitch, 0, period * pitch)
      stride = pitch
      period = lastRow = n
      source = dataSource
    }
    if (band) erase = data.erase
    for (const line of data.lines) drawLine(line)
    if (data.kernel || data.reset || data.lines.length) w.resetTiles()
    let checked = 0
    if (gpu && !band && (data.steps || resident)) {
      try {
        const bitmap = await gpuRun(
          resident ? null : planes[current],
          period,
          rule,
          data.steps,
          (device, buffer) => gpuRaster(device, buffer, period, n, data.view)
        )
        resident = true
        checked = period * period * data.steps
        postMessage(
          {
            bitmap,
            width: data.view.width,
            height: data.view.height,
            t: t + data.steps,
            period,
            checked
          },
          [bitmap]
        )
        t += data.steps
        return
      } catch (error) {
        recover(error)
      }
    }
    if (!gpu || band) {
      const batch = band ? data.steps : 1
      for (let i = 0; i < data.steps; i += batch) {
        const a = planes[current].byteOffset,
          b = planes[1 - current].byteOffset
        if (band) {
          storage[current].set(data.top, 12 * stride - data.top.length)
          storage[current].set(data.bottom, storage[current].length - 12 * stride)
          if (rule !== 6152 || period % 128) {
            w.genericStripe(period, lastRow - firstRow, rule, a, b)
            checked += period * (lastRow - firstRow)
          } else {
            const step = batch > 1 ? w.stripeBatch : w.stripeStep
            checked += 128 * step(period, lastRow - firstRow, a, b, batch)
          }
        } else if (rule === 6152 && period % 128 === 0) checked += 128 * w.sparseStep(period, a, b)
        else {
          w.directStep(period, rule, a, b)
          checked += period * period
        }
        current = 1 - current
        t += batch
      }
    }
    if (band) {
      const words = planes[current]
      const result = { t, checked }
      if (data.edges) {
        result.budget = rule === 6152 ? w.denseBudget() : 1
        const edge = Math.max(1, result.budget) * stride
        result.top = words.slice(0, edge)
        result.bottom = words.slice(-edge)
      }
      if (data.view) {
        const { height, size, y } = data.view
        const scale = size / n
        result.start = Math.max(0, Math.floor(y + firstRow * scale))
        const end = Math.min(height, Math.ceil(y + lastRow * scale))
        if (end > result.start) {
          result.pixels = rasterBoard(words, n, period, {
            ...data.view,
            firstRow,
            lastRow,
            startY: result.start,
            endPixel: end
          })
        }
      }
      postMessage(
        result,
        [result.top, result.bottom, result.pixels].filter(Boolean).map((a) => a.buffer)
      )
      return
    }
    const { width, height } = data.view
    const pixels = rasterBoard(planes[current], n, period, data.view)
    postMessage({ pixels, width, height, t, period, checked }, [pixels.buffer])
  }
}
if (typeof module !== 'undefined') module.exports = { metaTile, placeTiles }

// Each worker owns both planes of its strip. Only edge rows cross threads
// between ticks. A barrier keeps all neighbours on the same generation.
function stripePool(url, n, count) {
  const boundary = (i) => (i === count ? n : Math.floor((n * i) / count / 8) * 8)
  const workers = Array.from({ length: count }, () => new Worker(url))
  let edges,
    erase = false,
    closed = false
  function ask(i, message) {
    return new Promise((resolve, reject) => {
      const worker = workers[i]
      worker.onmessage = (e) => resolve(e.data)
      worker.onerror = reject
      worker.postMessage(message, message.top ? [message.top.buffer, message.bottom.buffer] : [])
    })
  }
  const all = (make) => Promise.all(workers.map((_, i) => ask(i, make(i))))
  let cellRule
  async function run(data) {
    const { steps, view, lines } = data
    if (data.kernel || data.reset) {
      cellRule = data.cellRule
      edges = await all((i) => ({
        ...data,
        band: { first: boundary(i), last: boundary(i + 1) },
        view: null,
        steps: 0,
        lines: [],
        edges: true
      }))
    }
    if (data.cellRule !== cellRule) {
      cellRule = data.cellRule
      edges = await all(() => ({ cellRule, lines: [], edges: true }))
    }
    // A stroke takes its paint/erase decision from the first cell, even
    // when the pointer crosses partitions before the next frame.
    for (let j = 0; j < lines.length; ) {
      const [x, y, , , first] = lines[j]
      if (first) {
        const owner = workers.findIndex((_, i) => y < boundary(i + 1))
        erase = await ask(owner, { read: [x, y] })
      }
      let end = j + 1
      while (end < lines.length && !lines[end][4]) end++
      const stroke = lines.slice(j, end)
      edges = await all(() => ({ lines: stroke, erase, edges: true }))
      j = end
    }
    let checked = 0
    for (let k = 0; k < steps; ) {
      const batch = Math.max(1, Math.min(steps - k, ...edges.map((e) => e.budget)))
      k += batch
      edges = await all((i) => ({
        steps: batch,
        lines: [],
        edges: true,
        top: edges[(i + count - 1) % count].bottom,
        bottom: edges[(i + 1) % count].top,
        view: k === steps ? view : null
      }))
      for (const part of edges) checked += part.checked
    }
    const parts = steps ? edges : await all(() => ({ lines: [], view }))
    const { width, height } = view
    const pixels = new Uint32Array(width * height).fill(0xff101308)
    for (const part of parts) {
      if (!part.pixels) continue
      const offset = part.start * width
      // A zoomed-out screen row can contain cells from adjacent strips.
      for (let x = 0; x < width; x++)
        if (part.pixels[x] === 0xff79f8b9) pixels[offset + x] = 0xff79f8b9
      pixels.set(part.pixels.subarray(width), offset + width)
      delete part.pixels
    }
    return {
      pixels,
      width,
      height,
      t: parts[0].t,
      period: n,
      checked,
      dense: edges.every((e) => e.budget >= 12)
    }
  }
  const pool = {
    postMessage(data) {
      run(data).then(
        (result) => {
          if (!closed) pool.onmessage({ data: result })
        },
        (error) => {
          if (!closed) {
            pool.terminate()
            pool.onerror(error)
          }
        }
      )
    },
    terminate() {
      closed = true
      workers.forEach((worker) => worker.terminate())
    }
  }
  return pool
}
