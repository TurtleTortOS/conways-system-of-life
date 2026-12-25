// A wire's BigInt is its truth table over the input assignments we care about.
// Sharing by function lets unrelated outputs reuse an intermediate expression.
function network(inputs, mask) {
  const pool = new Map()
  function intern(bits, op, args = []) {
    bits &= mask
    if (!pool.has(bits)) pool.set(bits, { bits, op, args })
    return pool.get(bits)
  }
  const zero = intern(0n, 'wasm_i32x4_splat(0)')
  const one = intern(mask, 'wasm_i32x4_splat(-1)')
  const pins = inputs.map((x) => intern(x.bits, x.id))
  function gate(op, a, b) {
    const bits = op === '^' ? a.bits ^ b.bits : op === '&' ? a.bits & b.bits : a.bits | b.bits
    return intern(bits, op, [a, b])
  }
  return { zero, one, pins, gate }
}

// Positive Davio expansion f = f0 XOR (x AND (f0 XOR f1)).
// The derivative is itself synthesized recursively, without adder templates.
function synthesize(inputs, targets, mask, order, mode) {
  const { pins, zero, one, gate } = network(inputs, mask)
  const memo = new Map()
  function expand(bits, i) {
    if (!bits) return zero
    if (bits === mask) return one
    if (memo.has(bits)) return memo.get(bits)
    const j = order[i],
      x = pins[j],
      shift = 1n << BigInt(j)
    const lo = bits & ~inputs[j].bits,
      hi = bits & inputs[j].bits
    const f0 = (lo | (lo << shift)) & mask,
      f1 = (hi | (hi >> shift)) & mask
    const next = (t) => expand(t, i + 1)
    let out
    if (f0 === f1) out = next(f0)
    else if (mode === 'shannon') {
      out = gate('|', gate('&', gate('^', x, one), next(f0)), gate('&', x, next(f1)))
    } else {
      const negative = mode === 'negative'
      const select = negative ? gate('^', x, one) : x
      out = gate('^', next(negative ? f1 : f0), gate('&', select, next(f0 ^ f1)))
    }
    memo.set(bits, out)
    return out
  }
  return targets.map((t) => expand(t, 0))
}

function describe(roots) {
  const ids = new Map(),
    gates = []
  function visit(node) {
    if (ids.has(node)) return ids.get(node)
    // Canonicalize commutative operands before assigning gate IDs.
    const args = [...node.args]
      .sort((a, b) => (a.bits < b.bits ? -1 : a.bits > b.bits ? 1 : 0))
      .map(visit)
    const depth = args.length ? 1 + Math.max(...args.map((a) => a.depth)) : 0
    const id = args.length ? 'g' + gates.length : node.op
    if (args.length)
      gates.push({
        node,
        line: 'V ' + id + ' = ' + args[0].id + ' ' + node.op + ' ' + args[1].id + ';'
      })
    ids.set(node, { id, depth })
    return ids.get(node)
  }
  const outputs = roots.map(visit)
  return { gates, outputs, cost: gates.length, depth: Math.max(...outputs.map((x) => x.depth)) }
}

// Compute observability by forcing a node to 0 and 1. A replacement may
// disagree wherever no output can observe it. Never feed a descendant back.
function rewrite(inputs, roots, mask) {
  const { gates } = describe(roots)
  const results = new Map()
  for (const { node } of gates) {
    const { pins, zero, one } = network(inputs, mask)
    // Keep alternate implementations of the same function during search.
    // Interning by truth table here would silently restore the first circuit.
    function gate(op, a, b) {
      const bits = op === '^' ? a.bits ^ b.bits : op === '&' ? a.bits & b.bits : a.bits | b.bits
      return { bits, op, args: [a, b] }
    }
    const affected = new Set([node])
    const independent = [...pins, zero, one]
    for (const { node: g } of gates) {
      if (g.args.some((a) => affected.has(a))) affected.add(g)
      if (!affected.has(g)) independent.push(g)
    }
    function replace(value) {
      const memo = new Map([[node, value]])
      function visit(g) {
        if (!affected.has(g)) return g
        if (!memo.has(g)) memo.set(g, gate(g.op, ...g.args.map(visit)))
        return memo.get(g)
      }
      return roots.map(visit)
    }
    const off = replace(zero),
      on = replace(one)
    const care = off.reduce((m, x, i) => m | (x.bits ^ on[i].bits), 0n)
    function tryWire(x) {
      if ((x.bits ^ node.bits) & care) return
      const next = replace(x)
      if (next.some((v, i) => v.bits !== roots[i].bits)) throw Error('Invalid rewrite')
      const d = describe(next)
      if (d.cost > gates.length) return
      const signature = d.gates.map((g) => g.line).join('') + d.outputs.map((o) => o.id).join(',')
      results.set(signature, next)
    }
    // Index one-gate functions by their observable bits. A second XOR
    // can then solve a missing term directly, without a cubic search.
    const terms = new Map()
    for (const [i, a] of independent.entries()) {
      tryWire(a)
      for (let j = 0; j < i; j++)
        for (const op of ['^', '&', '|']) {
          const term = gate(op, a, independent[j])
          tryWire(term)
          terms.set(term.bits & care, term)
        }
    }
    for (const x of independent) {
      const term = terms.get((node.bits ^ x.bits) & care)
      if (term) tryWire(gate('^', x, term))
    }
  }
  return results
}
module.exports = { network, synthesize, describe, rewrite }
