const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const tilePeriod = require('./period.js')

assert.equal(typeof tilePeriod, 'function')
assert.deepStrictEqual(tilePeriod(new Uint32Array([1])), new Uint32Array([1]))
assert.deepStrictEqual(tilePeriod(new Uint32Array([0])), new Uint32Array([0]))

// Uniform boards collapse to one bit, whether empty, full, or wrapped at 32.
assert.deepStrictEqual(tilePeriod(new Uint32Array(7)), new Uint32Array([0]))
assert.deepStrictEqual(tilePeriod(new Uint32Array(8).fill(0xff)), new Uint32Array([1]))
assert.deepStrictEqual(tilePeriod(new Uint32Array(32).fill(0xffffffff)), new Uint32Array([1]))

// Checkerboards have a 2x2 tile in both phases, including the 32-bit sign bit.
const checker = (n) => {
  const rows = new Uint32Array(n)
  const width = 0xffffffff >>> (32 - n)
  for (let y = 0; y < n; y++) {
    let row = 0
    for (let x = 0; x < n; x++) if ((x + y) % 2 === 0) row |= 1 << x
    rows[y] = row & width
  }
  return rows
}
assert.deepStrictEqual(tilePeriod(checker(4)), new Uint32Array([1, 2]))
const flipped = checker(6).map((row) => ~row & 0x3f)
assert.deepStrictEqual(tilePeriod(flipped), new Uint32Array([2, 1]))
assert.deepStrictEqual(tilePeriod(checker(32)), new Uint32Array([1, 2]))

// An odd torus cannot wrap a checkerboard into a period-two square tile.
const odd = new Uint32Array([0x15, 0x0a, 0x15, 0x0a, 0x15])
assert.deepStrictEqual(tilePeriod(odd), odd)

// Periodic 16x16 pattern whose input uses bit 31 and wraps onto row 16.
const wrapped = new Uint32Array(32)
wrapped[0] = 0x80008000
wrapped[16] = 0x80008000
const wrappedTile = new Uint32Array(16)
wrappedTile[0] = 0x8000
assert.deepStrictEqual(tilePeriod(wrapped), wrappedTile)

// A lone cell at the 32x32 high-bit corner stays unsigned and keeps period 32.
const high = new Uint32Array(32)
high[0] = 0x80000000
const signed = new Int32Array(32)
signed[0] = -0x80000000
assert.deepStrictEqual(tilePeriod(high), high)
assert.deepStrictEqual(tilePeriod(signed), high)

// Irrelevant high/sign bits outside the n-bit torus are discarded.
const dirty = new Uint32Array([
  0x8000002d, 0x4000001a, 0xc0000033, 0x80000026, 0x2000000d, 0x10000038
])
const irregular = new Uint32Array([0x2d, 0x1a, 0x33, 0x26, 0x0d, 0x38])
assert.deepStrictEqual(tilePeriod(dirty), irregular)

// A horizontal period of 2 and a vertical period of 3 force a 6x6 square tile.
const mixed = new Uint32Array([0x15, 0x0a, 0x00, 0x15, 0x0a, 0x00])
assert.deepStrictEqual(tilePeriod(mixed), mixed)

// The function survives serialization without surrounding module scope.
const standalone = new Function('return (' + tilePeriod.toString() + ')')()
assert.deepStrictEqual(standalone(checker(4)), new Uint32Array([1, 2]))
assert.throws(() => standalone(new Uint32Array(0)), RangeError)
assert.throws(() => standalone(new Uint32Array(33)), RangeError)

// The CommonJS guard must not throw when the source is loaded without module.
const text = fs.readFileSync(require.resolve('./period.js'), 'utf8')
const context = vm.createContext({})
vm.runInContext(text, context)
assert.equal(typeof context.tilePeriod, 'function')
assert.deepStrictEqual(Array.from(context.tilePeriod(checker(4))), [1, 2])

console.log('period tests passed')
