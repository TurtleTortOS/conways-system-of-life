const assert = require('node:assert/strict')
const { network, synthesize, describe, rewrite } = require('./network.cjs')
const pins = [0xaan, 0xccn, 0xf0n].map((bits, i) => ({ bits, id: 'abc'[i] }))
// Exhaust all three-input functions, including constants and shared outputs.
for (const mode of ['davio', 'negative', 'shannon']) {
  for (let t = 0n; t < 256n; t++) {
    const targets = [t, t ^ 255n, t]
    const roots = synthesize(pins, targets, 255n, [2, 0, 1], mode)
    assert.deepEqual(
      roots.map((r) => r.bits),
      targets
    )
    assert.equal(roots[0], roots[2])
  }
}
// Under the final AND with a, the b term in (a OR b) is unobservable.
const {
  pins: [a, b],
  gate
} = network(pins, 255n)
const root = gate('&', a, gate('|', a, b))
// Functional sharing already eliminates that redundancy in a single pool.
assert.equal(root, a)
const isolated = { op: '&', args: [a, gate('|', a, b)], bits: a.bits }
const options = [...rewrite(pins, [isolated], 255n).values()]
assert.ok(options.some((roots) => describe(roots).cost === 0))
assert.ok(options.every(([out]) => out.bits === a.bits))
// Distinct XOR trees must survive even though they have identical outputs.
const c = network(pins, 255n).pins[2]
const parity = gate('^', a, gate('^', b, c))
const trees = [...rewrite(pins, [parity], 255n).values()]
assert.equal(trees.filter((roots) => describe(roots).cost === 2).length, 3)
assert.ok(trees.every(([out]) => out.bits === parity.bits))
console.log('General network synthesis and rewrite tests passed')
