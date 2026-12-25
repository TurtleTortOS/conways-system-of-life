// HashLife: canonical quadrants, memoized central-half successors, toroidal root.
// A level-k node can advance at most 2^(k-2) generations without outside data.
function hashLife() {
  const nodes = [
      { id: 0, level: 0, e: 1 },
      { id: 1, level: 0 }
    ],
    index = new Map()
  const empty = [nodes[0]],
    leaves = new Array(16)
  function intern(a, b, c, d) {
    const key = a.id + ',' + b.id + ',' + c.id + ',' + d.id
    let node = index.get(key)
    if (!node) {
      if (nodes.length >= 250000) throw Error('HashLife cache full')
      node = { id: nodes.length, level: a.level + 1, a, b, c, d }
      if (a.e && b === a && c === a && d === a) node.e = 1
      nodes.push(node)
      index.set(key, node)
    }
    return node
  }
  function ensureEmpty(level) {
    while (empty.length <= level) {
      const e = empty[empty.length - 1]
      let node
      if (e.level === 0 && leaves[0]) node = leaves[0]
      else {
        node = intern(e, e, e, e)
        if (e.level === 0) leaves[0] = node
      }
      empty.push(node)
    }
    return empty[level]
  }
  function join(a, b, c, d) {
    if (a.e && a === b && b === c && c === d) return ensureEmpty(a.level + 1)
    return intern(a, b, c, d)
  }
  function leaf(i) {
    let node = leaves[i]
    if (!node) {
      node = intern(nodes[i & 1], nodes[(i >> 1) & 1], nodes[(i >> 2) & 1], nodes[(i >> 3) & 1])
      leaves[i] = node
    }
    return node
  }
  const center = (q) => join(q.a.d, q.b.c, q.c.b, q.d.a)
  function successor(q, power) {
    if (q.e) return ensureEmpty(q.level - 1)
    if (q.memo?.[power]) return q.memo[power]
    const { a, b, c, d } = q
    let result
    if (q.level === 2) {
      const cells = [a.a, a.b, b.a, b.b, a.c, a.d, b.c, b.d, c.a, c.b, d.a, d.b, c.c, c.d, d.c, d.d]
      const evolve = (i) => {
        let count = 0
        for (const j of [-5, -4, -3, -1, 1, 3, 4, 5]) count += cells[i + j].id
        return nodes[+(count === 3 || (count === 2 && cells[i].id === 1))]
      }
      result = join(evolve(5), evolve(6), evolve(9), evolve(10))
    } else {
      const full = power === q.level - 2
      const half = full ? power - 1 : power
      const nine = [
        a,
        join(a.b, b.a, a.d, b.c),
        b,
        join(a.c, a.d, c.a, c.b),
        center(q),
        join(b.c, b.d, d.a, d.b),
        c,
        join(c.b, d.a, c.d, d.c),
        d
      ].map((s) => (full ? successor(s, half) : center(s)))
      const one = (i) => successor(join(nine[i], nine[i + 1], nine[i + 3], nine[i + 4]), half)
      result = join(one(0), one(1), one(3), one(4))
    }
    if (!q.memo) q.memo = []
    q.memo[power] = result
    return result
  }
  return (data, n, steps) => {
    const stride = n / 32,
      bit = (x, y) => nodes[(data[y * stride + (x >> 5)] >>> (x & 31)) & 1]
    function zeroBlock(x, y, size) {
      const w = x >>> 5,
        width = size >>> 5
      for (let row = y; row < y + size; row++) {
        const base = row * stride + w
        for (let i = 0; i < width; i++) if (data[base + i]) return false
      }
      return true
    }
    function build(x, y, size, level) {
      if (size >= 32 && zeroBlock(x, y, size)) return ensureEmpty(level)
      if (size === 2)
        return leaf(
          bit(x, y).id |
            (bit(x + 1, y).id << 1) |
            (bit(x, y + 1).id << 2) |
            (bit(x + 1, y + 1).id << 3)
        )
      const h = size / 2
      return join(
        build(x, y, h, level - 1),
        build(x + h, y, h, level - 1),
        build(x, y + h, h, level - 1),
        build(x + h, y + h, h, level - 1)
      )
    }
    let root = build(0, 0, n, Math.log2(n))
    while (steps) {
      const power = Math.floor(Math.log2(Math.min(n / 2, steps)))
      const tile = join(root.d, root.c, root.b, root.a)
      root = successor(join(tile, tile, tile, tile), power)
      steps -= 2 ** power
    }
    data.fill(0)
    function write(q, x, y, size) {
      if (q.e) return
      if (size === 1) {
        data[y * stride + (x >> 5)] |= q.id << (x & 31)
        return
      }
      const h = size / 2
      write(q.a, x, y, h)
      write(q.b, x + h, y, h)
      write(q.c, x, y + h, h)
      write(q.d, x + h, y + h, h)
    }
    write(root, 0, 0, n)
    return data
  }
}

function largeWorker() {
  let wasm, hash, shared
  onmessage = ({ data: message }) => {
    if (message.hashed) {
      try {
        hash ??= hashLife()
        hash(message.data, message.n, message.steps)
        postMessage({ data: message.data }, [message.data.buffer])
      } catch (e) {
        hash = null
        postMessage({ error: e.message })
      }
      return
    }
    if (message.shared) {
      if (message.source) {
        shared = { source: message.source, output: message.output, n: message.n }
        if (message.kernel) wasm ??= new WebAssembly.Instance(message.kernel).exports
        return
      }
      try {
        const { source, output, n } = shared
        const length = message.length
        const buffer = (i) => new Uint32Array(wasm.memory.buffer, wasm.wideBuffer(i), length)
        buffer(0).set(source.subarray(0, length))
        const skipped = wasm.bandRun(n, length / (n / 32), message.steps, +message.sparse)
        const border = message.steps * (n / 32)
        output.set(buffer(message.steps & 1).subarray(border, length - border), 0)
        postMessage({ shared: true, skipped })
      } catch (e) {
        postMessage({ shared: true, error: e.message })
      }
      return
    }
    wasm ??= new WebAssembly.Instance(message.kernel).exports
    const buffer = (i) =>
      new Uint32Array(wasm.memory.buffer, wasm.wideBuffer(i), message.data.length)
    buffer(0).set(message.data)
    const skipped = wasm.bandRun(
      message.n,
      message.data.length / (message.n / 32),
      message.steps,
      +message.sparse
    )
    const border = message.steps * (message.n / 32)
    message.data.set(buffer(message.steps & 1).subarray(border, message.data.length - border))
    postMessage({ data: message.data.subarray(0, message.data.length - 2 * border), skipped }, [
      message.data.buffer
    ])
  }
}

// Private WASM memories keep the standalone file usable without isolation headers.
function largePool(kernel, n, count) {
  const url = URL.createObjectURL(
    new Blob([hashLife.toString(), '\n(', largeWorker.toString(), ')()'], {
      type: 'text/javascript'
    })
  )
  const workers = Array.from({ length: count }, () => new Worker(url))
  URL.revokeObjectURL(url)
  const stride = n / 32
  const recycled = []
  const shared =
    typeof crossOriginIsolated !== 'undefined' &&
    crossOriginIsolated &&
    typeof SharedArrayBuffer !== 'undefined'
      ? Array.from({ length: count }, () => ({ sent: false, source: null, output: null }))
      : null
  function send(worker, data, steps, sparse, hashed) {
    return new Promise((resolve, reject) => {
      worker.cancel = () => reject(Error('Cancelled'))
      worker.onerror = (e) => reject(Error(e.message))
      worker.onmessage = ({ data }) => (data.error ? reject(Error(data.error)) : resolve(data))
      worker.postMessage(
        { kernel: worker.loaded ? null : kernel, data, n, steps, sparse, hashed },
        [data.buffer]
      )
      if (!hashed) worker.loaded = true
    })
  }
  function sendShared(worker, length, steps, sparse) {
    return new Promise((resolve, reject) => {
      worker.cancel = () => reject(Error('Cancelled'))
      worker.onerror = (e) => reject(Error(e.message))
      worker.onmessage = ({ data }) => (data.error ? reject(Error(data.error)) : resolve(data))
      worker.postMessage({ shared: true, length, steps, sparse })
    })
  }
  return {
    close() {
      workers.forEach((w) => {
        w.cancel?.()
        w.terminate()
      })
    },
    async hash(data, steps) {
      return (await send(workers[0], data, steps, false, true)).data
    },
    async bands(src, steps, sparse) {
      const dst = new Uint32Array(src.length)
      let skipped = 0
      await Promise.all(
        workers.map(async (worker, i) => {
          const y = Math.floor((n * i) / count),
            end = Math.floor((n * (i + 1)) / count)
          const rows = end - y
          const length = (rows + 2 * steps) * stride
          const start = ((y + n - steps) % n) * stride
          if (shared) {
            const state = shared[i]
            if (!state.source || state.source.length < length) {
              state.source = new Uint32Array(new SharedArrayBuffer(length * 4))
              state.output = new Uint32Array(new SharedArrayBuffer(length * 4))
              worker.postMessage({
                shared: true,
                source: state.source,
                output: state.output,
                n,
                kernel: state.sent ? null : kernel
              })
              state.sent = true
            }
            const band = state.source.subarray(0, length)
            band.set(src.subarray(start, start + length))
            if (start + length > src.length)
              band.set(src.subarray(0, start + length - src.length), src.length - start)
            const result = await sendShared(worker, length, steps, sparse)
            dst.set(state.output.subarray(0, rows * stride), y * stride)
            skipped += result.skipped
            return
          }
          const band = recycled[i]?.length === length ? recycled[i] : new Uint32Array(length)
          band.set(src.subarray(start, start + band.length))
          if (start + band.length > src.length)
            band.set(src.subarray(0, start + band.length - src.length), src.length - start)
          const result = await send(worker, band, steps, sparse, false)
          recycled[i] = new Uint32Array(result.data.buffer)
          dst.set(result.data, y * stride)
          skipped += result.skipped
        })
      )
      return { data: dst, skipped }
    }
  }
}
if (typeof module !== 'undefined') module.exports = hashLife
