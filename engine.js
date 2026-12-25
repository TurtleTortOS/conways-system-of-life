// One 32-bit word per row. Rule index = birth + 512 * survival.
function life(n) {
  // Wide boards use arbitrary-width rows. Keep the original 32-bit hot path separate.
  const wide = n > 32
  const full = (1n << BigInt(n)) - 1n,
    shift = BigInt(n - 1)
  const rotate = (r) => ((r << 1n) & full) | (r >> shift)
  const reverse = (r) => (r >> 1n) | ((r & 1n) << shift)
  function wideStep(rows, out) {
    let changed = 0n,
      live = 0n
    for (let y = 0; y < n; y++) {
      const a = rows[(y + n - 1) % n],
        b = rows[y],
        c = rows[(y + 1) % n]
      let ones = 0n,
        twos = 0n,
        fours = 0n,
        eights = 0n
      for (const v of [rotate(a), a, reverse(a), rotate(b), reverse(b), rotate(c), c, reverse(c)]) {
        const two = ones & v,
          four = twos & two
        eights |= fours & four
        fours ^= four
        twos ^= two
        ones ^= v
      }
      let value = 0n
      for (let i = 0; i <= 8; i++)
        if (gates[i]) {
          const matches =
            i === 8
              ? eights
              : (i & 1 ? ones : ~ones) & (i & 2 ? twos : ~twos) & (i & 4 ? fours : ~fours) & ~eights
          value |= matches & (gates[i] === 513 ? full : gates[i] === 1 ? ~b : b)
        }
      out[y] = value & full
      live |= out[y]
      changed |= out[y] ^ b
    }
    return changed ? 0 : live ? 2 : 1
  }
  const mask = 0xffffffff >>> (32 - n)
  const left = (r) => (r << 1) | (r >>> (n - 1))
  const right = (r) => (r >>> 1) | (r << (n - 1))
  const carry = (a, b, c) => (a & b) | ((a ^ b) & c)
  const gates = new Int32Array(9)
  function setRule(rule) {
    for (let i = 0; i <= 8; i++) gates[i] = (rule >> i) & 513
  }
  function step(rows, out) {
    let changed = 0,
      live = 0
    for (let y = 0; y < n; y++) {
      const a = rows[y ? y - 1 : n - 1],
        b = rows[y],
        c = rows[y + 1 === n ? 0 : y + 1]
      // Sum three neighbors above, three below and two beside in parallel.
      const u = left(a) ^ a ^ right(a),
        v = left(c) ^ c ^ right(c)
      const w = left(b) ^ right(b)
      const p = carry(left(a), a, right(a)),
        q = carry(left(c), c, right(c))
      const r = left(b) & right(b),
        s = carry(u, v, w)
      const ones = u ^ v ^ w,
        twos = p ^ q ^ r ^ s
      const hi = carry(p, q, r),
        extra = (p ^ q ^ r) & s
      const fours = hi ^ extra,
        eights = hi & extra
      let next = 0
      for (let i = 0; i <= 8; i++) {
        const gate = gates[i]
        if (!gate) continue
        const matches =
          i === 8
            ? eights
            : (i & 1 ? ones : ~ones) & (i & 2 ? twos : ~twos) & (i & 4 ? fours : ~fours) & ~eights
        next |= matches & (gate === 513 ? -1 : gate === 1 ? ~b : b)
      }
      out[y] = next & mask
      changed |= out[y] ^ b
      live |= out[y]
    }
    return changed ? 0 : live ? 2 : 1
  }
  const evolve = wide ? wideStep : step
  function copy(to, from) {
    if (wide) for (let i = 0; i < n; i++) to[i] = from[i]
    else to.set(from)
  }
  const first = wide ? Array(n).fill(0n) : new Uint32Array(n),
    second = first.slice(),
    checkpoint = first.slice()
  function classify(seed, rule, limit) {
    setRule(rule)
    let a = first,
      b = second,
      span = 1,
      age = 0
    copy(a, seed)
    copy(checkpoint, seed)
    for (let t = 1; t <= limit; t++) {
      const fixed = evolve(a, b)
      if (fixed) return [fixed, t]
      // Brent cycle detection, comparing every word before retiring a rule.
      let j = 0
      while (j < n && b[j] === checkpoint[j]) j++
      if (j === n) return [3, t]
      if (++age === span) {
        copy(checkpoint, b)
        span *= 2
        age = 0
      }
      const temp = a
      a = b
      b = temp
    }
    return [4, limit]
  }
  return { step: evolve, setRule, classify }
}

// XOR with the seeded board preserves the Gray-code bijection and makes
// configuration zero the exact board used for the rule sweep.
function configuration(seed, id, out) {
  const n = seed.length,
    mask = (1n << BigInt(n)) - 1n
  let bits = id ^ (id >> 1n)
  for (let i = 0; i < n; i++) {
    out[i] = seed[i] ^ (n > 32 ? bits & mask : Number(bits & mask))
    bits >>= BigInt(n)
  }
  return out
}

function wideEngine(wasm, n) {
  const stride = Math.ceil(n / 32)
  const buffers = [0, 1].map(
    (i) => new Uint32Array(wasm.memory.buffer, wasm.wideBuffer(i), stride * n)
  )
  function pack(rows) {
    let i = 0
    for (let row of rows) {
      for (let x = 0; x < stride; x++) {
        buffers[0][i++] = Number(row & 0xffffffffn)
        row >>= 32n
      }
    }
  }
  function unpack(data, out) {
    let i = data.length
    for (let y = n - 1; y >= 0; y--) {
      let row = 0n
      for (let x = 0; x < stride; x++) row = (row << 32n) | BigInt(data[--i])
      out[y] = row
    }
  }
  function run(rows, rule, steps, out) {
    pack(rows)
    const result = wasm.wideRun(n, rule, steps, out ? 0 : 1)
    if (out) unpack(buffers[steps & 1], out)
    return result
  }
  // Playback owns its buffers. Only editing needs a full readback.
  run.playback = (render) => {
    let current = buffers[0]
    return {
      load(rows) {
        pack(rows)
        current = buffers[0]
      },
      snapshot() {
        return current.slice()
      },
      commit(data) {
        current.set(data)
      },
      read(rows) {
        unpack(current, rows)
      },
      forecast(rule) {
        if (current !== buffers[0]) buffers[0].set(current)
        current = buffers[0]
        wasm.wideRun(n, rule, 1, 0)
        return buffers
      },
      advance(rule, steps) {
        if (current !== buffers[0]) buffers[0].set(current)
        wasm.wideRun(n, rule, steps, 0)
        current = buffers[steps & 1]
      },
      draw(...options) {
        return render(current, n, ...options)
      }
    }
  }
  return run
}

function sweep() {
  onmessage = ({ data: { seed, limit, base, kernel, fixed, offset, length, sample } }) => {
    const wasm = kernel && new WebAssembly.Instance(kernel).exports
    const wide = wasm && seed.length > 32 ? wideEngine(wasm, seed.length) : null
    const input =
      wasm && !wide ? new Uint32Array(wasm.memory.buffer, wasm.input(), seed.length) : seed.slice()
    if (wasm && !wide) input.set(seed)
    const engine = wasm ? null : life(seed.length)
    // One uniform draw per disjoint interval. Keep only the current batch.
    const pool = new Uint32Array(1024)
    let cursor = pool.length
    function draw(index) {
      const low = (index * sample.space) / sample.total
      const width = ((index + 1n) * sample.space) / sample.total - low
      const bits = (width - 1n).toString(2).length
      const mask = (1n << BigInt(bits)) - 1n
      let value
      do {
        value = 0n
        for (let i = 0; i < bits; i += 32) {
          if (cursor === pool.length) {
            crypto.getRandomValues(pool)
            cursor = 0
          }
          value = (value << 32n) | BigInt(pool[cursor++])
        }
        value &= mask
      } while (value >= width)
      return low + value
    }
    function batch({ base, offset, length }) {
      // Within each aligned batch, incrementing the Gray code flips one bit.
      if (!sample && fixed != null) configuration(seed, offset + BigInt(base), input)
      const results = new Uint8Array(length)
      const times = new Uint32Array(length)
      const ids = sample ? [] : null
      let steps = 0
      for (let i = 0; i < results.length; i++) {
        const rule = fixed ?? base + i
        if (sample) {
          ids[i] = draw(offset + BigInt(base + i))
          configuration(seed, ids[i], input)
        } else if (fixed != null && i) {
          const bit = 31 - Math.clz32(i & -i)
          input[Math.floor(bit / seed.length)] ^=
            seed.length > 32 ? 1n << BigInt(bit) : 1 << (bit % seed.length)
        }
        if (wasm) {
          const packed = wide ? wide(input, rule, limit) : wasm.classify(seed.length, rule, limit)
          results[i] = packed & 7
          steps += times[i] = packed >>> 3
          continue
        }
        const [kind, t] = engine.classify(input, rule, limit)
        results[i] = kind
        steps += times[i] = t
      }
      postMessage({ base, results, steps, ids, times })
    }
    onmessage = (event) => batch(event.data)
    batch({ base, offset, length })
  }
}
if (typeof module !== 'undefined') module.exports = life
if (typeof module !== 'undefined') module.exports.wideEngine = wideEngine
