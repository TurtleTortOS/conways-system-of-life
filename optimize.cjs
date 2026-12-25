// Offline search. Requires Clang, wasm-ld and Playwright with Chromium.
// node optimize.cjs [number of challengers]. Never edits the production kernel.
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const { network, synthesize, describe, rewrite } = require('./network.cjs')
const source = fs.readFileSync(path.join(__dirname, 'sweep.c'), 'utf8')
const start = source.indexOf('            V s = carry(')
const end = source.indexOf('            // For each neighbor', start)
if (start < 0 || end < start) throw Error('Missing neighbor accumulator')

// Truth tables for six input wires. w and r encode two cells, so 11 is impossible.
const inputs = 'uvwpqr'
const table = (fn) =>
  Array.from({ length: 64 }, (_, i) => i).reduce(
    (bits, i) =>
      fn(...Array.from(inputs, (_, j) => (i >> j) & 1)) ? bits | (1n << BigInt(i)) : bits,
    0n
  )
const valid = table((u, v, w, p, q, r) => !(w & r))
const target = [1, 2, 4, 8].map(
  (bit) => table((u, v, w, p, q, r) => (u + v + w + 2 * (p + q + r)) & bit) & valid
)

const pins = Array.from(inputs, (id, i) => ({ id, bits: table((...xs) => xs[i]) }))
function circuit(low, high, forms) {
  const wires = pins.map((x) => ({ ...x, op: x.id, args: [], depth: 0 }))
  const gates = new Map()
  function op(a, b, symbol) {
    const key = [a.id, b.id].sort().join(symbol)
    if (!gates.has(key)) {
      const bits =
        symbol === '^' ? a.bits ^ b.bits : symbol === '&' ? a.bits & b.bits : a.bits | b.bits
      gates.set(key, {
        id: 'g' + gates.size,
        bits,
        depth: 1 + Math.max(a.depth, b.depth),
        op: symbol,
        args: [a, b],
        expr: a.id + ' ' + symbol + ' ' + b.id
      })
    }
    return gates.get(key)
  }
  const xor = (a, b) => op(a, b, '^'),
    and = (a, b) => op(a, b, '&'),
    or = (a, b) => op(a, b, '|')
  function add(a, b, c, form) {
    const x = xor(a, b)
    const carry =
      form === 0
        ? or(and(a, b), and(x, c))
        : form === 1
          ? xor(a, and(x, xor(a, c)))
          : or(and(a, b), and(or(a, b), c))
    return [xor(x, c), carry]
  }
  const [ones, carry] = add(...low.map((i) => wires[i]), forms[0])
  const upper = [...wires.slice(3), carry]
  const [a, b, c, d] = high.map((i) => upper[i])
  let twos, fours, eights, merged
  if (forms[1] === 3) {
    // Two half adders in parallel. Their carries and the parity carry
    // cannot all be set, and only the first two can coincide.
    const x = xor(a, b),
      y = xor(c, d),
      left = and(a, b),
      right = and(c, d),
      odd = and(x, y)
    twos = xor(x, y)
    fours = xor(xor(left, right), odd)
    eights = and(left, right)
    merged = '(' + left.id + ' | ' + right.id + ' | ' + odd.id + ')'
  } else {
    const [sum, hi] = add(a, b, c, forms[1])
    twos = xor(sum, d)
    const extra = and(sum, d)
    fours = xor(hi, extra)
    eights = and(hi, extra)
    merged = '(' + hi.id + ' | ' + extra.id + ')'
  }
  const outputs = [ones, twos, fours, eights]
  if (outputs.some((wire, i) => (wire.bits & valid) !== target[i])) throw Error('Invalid counter')
  const lines = Array.from(gates.values(), (g) => 'V ' + g.id + ' = ' + g.expr + ';')
  lines.push(
    'V ones = ' + ones.id + ', twos = ' + twos.id + ', eights = ' + outputs[3].id + ';',
    'V fours = circuit == AS_FOUR ? ' + merged + ' : ' + outputs[2].id + ';'
  )
  return {
    outputs,
    cost: gates.size,
    depth: Math.max(...outputs.map((x) => x.depth)),
    code: lines.map((x) => '            ' + x + '\n').join('')
  }
}
function permutations(xs) {
  return xs.length
    ? xs.flatMap((i) => permutations(xs.filter((j) => j !== i)).map((p) => [i, ...p]))
    : [[]]
}
const candidates = []
for (const low of permutations([0, 1, 2]))
  for (const high of permutations([0, 1, 2, 3]))
    for (let i = 0; i < 12; i++)
      candidates.push({
        ...circuit(low, high, [i % 3, Math.floor(i / 3)]),
        name: low.join('') + '-' + high.join('') + '-' + i
      })
// Round-robin the four upper adder designs before testing small variations.
// Swapping the first two operands of a symmetric gate adds no new topology.
const buckets = [[], [], [], []],
  seen = new Set()
for (const c of candidates.sort((a, b) => a.cost + a.depth - b.cost - b.depth)) {
  const [, order, form] = c.name.split('-')
  const key = form + ':' + order.indexOf('3')
  if (!seen.has(key)) {
    seen.add(key)
    buckets[Math.floor(Number(form) / 3)].push(c)
  }
}
const shortlist = []
while (buckets.some((b) => b.length))
  for (const bucket of buckets) {
    if (bucket.length) shortlist.push(bucket.shift())
  }
function generalSearch() {
  const full = (1n << 64n) - 1n
  const exact = [1, 2, 4, 8].map((bit) =>
    table((u, v, w, p, q, r) => (u + v + w + 2 * (p + q + r)) & bit)
  )
  const found = new Map()
  function record(roots, family) {
    if (roots.some((r, i) => (r.bits & valid) !== target[i])) throw Error('Network mismatch')
    const { gates, outputs, cost, depth } = describe(roots)
    const [a, b, c, d] = outputs.map((x) => x.id)
    const lines = gates.map((g) => g.line)
    lines.push(
      'V ones = ' + a + ', twos = ' + b + ', eights = ' + d + ';',
      'V fours = circuit == AS_FOUR ? (' + c + ' | eights) : ' + c + ';'
    )
    const code = lines.map((x) => '            ' + x + '\n').join('')
    if (!found.has(code))
      found.set(code, { name: family + '-' + found.size, code, cost, depth, roots })
  }
  for (const order of permutations([0, 1, 2, 3, 4, 5])) {
    for (const mode of ['davio', 'negative', 'shannon']) {
      record(synthesize(pins, exact, full, order, mode), mode)
      record(synthesize(pins, target, full, order, mode), mode)
    }
  }
  const rank = (a, b) => a.cost + a.depth - b.cost - b.depth
  const direct = [...found.values()].sort(rank)
  // Rebuild under the valid-input mask to eliminate unreachable combinations.
  function normalize(roots) {
    const net = network(pins, valid)
    const visit = (g) =>
      g.args.length
        ? net.gate(g.op, ...g.args.map(visit))
        : net.pins.find((x) => x.op === g.op) || (g.bits ? net.one : net.zero)
    return roots.map(visit)
  }
  const seeds = [
    ...shortlist.slice(0, 8).map((c) => c.outputs),
    ...direct.slice(0, 4).map((c) => c.roots)
  ]
  for (const seed of seeds) {
    const roots = normalize(seed)
    record(roots, 'shared')
    for (const next of rewrite(pins, roots, valid).values()) record(next, 'rewrite')
  }
  const ranked = [...found.values()].sort(rank)
  console.log(
    found.size,
    'distinct verified networks. Best gate count/depth:',
    ranked[0].cost,
    ranked[0].depth
  )
  // Include the best direct synthesis and a genuine rewrite even when
  // template-derived circuits dominate the structural score.
  const rewriteBest = ranked.find((c) => c.name.startsWith('rewrite'))
  return [...new Set([ranked[0], rewriteBest, direct[0], ...ranked].filter(Boolean))]
}
async function main() {
  const networks = generalSearch()
  const scores = []
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'life-search-'))
  console.log(candidates.length, 'verified counters. Results in', dir)
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  try {
    const page = await browser.newPage()
    let expected
    for (const c of [{ name: 'baseline' }, ...networks.slice(0, Number(process.argv[2] || 6))]) {
      const cwd = path.join(dir, c.name)
      fs.mkdirSync(cwd)
      for (const file of [
        'build.sh',
        'template.html',
        'app.js',
        'engine.js',
        'large.js',
        'navigation.js',
        'focus.js',
        'period.js',
        'raster.js',
        'meta.js',
        'meta-on.rle',
        'meta-off.rle',
        'otca.rle',
        'otca-off.rle',
        'test-logic.cjs'
      ])
        fs.copyFileSync(path.join(__dirname, file), path.join(cwd, file))
      fs.writeFileSync(
        path.join(cwd, 'sweep.c'),
        c.code ? source.slice(0, start) + c.code + source.slice(end) : source
      )
      execFileSync('sh', ['build.sh'], { cwd })
      execFileSync(process.execPath, ['test-logic.cjs'], { cwd })
      scores.push({ name: c.name, cost: c.cost, depth: c.depth, runs: [] })
    }
    async function measure(entry) {
      const cwd = path.join(dir, entry.name)
      await page.goto(pathToFileURL(path.join(cwd, 'index.html')).href)
      await page.fill('#size', '32')
      await page.fill('#limit', '10000')
      await page.press('#limit', 'Tab')
      await page.click('#run')
      await page.waitForFunction(() => !workers.length, null, { timeout: 90000 })
      const [status, classes] = await page.evaluate(() => [
        $('progress').value,
        Array.from(kinds).join('')
      ])
      if (!status.includes('SIMD') || classes.includes('0')) throw Error(status)
      const check = classes + status.split(' · ')[2]
      if (expected && expected !== check) throw Error('Sweep mismatch ' + entry.name)
      expected = check
      entry.runs.push(parseFloat(status.split(' · ')[1]))
      entry.ms = [...entry.runs].sort((a, b) => a - b)[Math.floor(entry.runs.length / 2)]
      console.log(entry.name, status)
    }
    for (const entry of scores) await measure(entry)
    const baseline = scores[0]
    const best = scores.slice(1).sort((a, b) => a.ms - b.ms)[0]
    if (best) {
      // Reverse the order in round two, then restore it in round three.
      for (const entry of [best, baseline, baseline, best]) await measure(entry)
      console.log('Three-run medians (ms)', baseline.name, baseline.ms, best.name, best.ms)
    }
    scores.sort((a, b) => a.ms - b.ms)
    fs.writeFileSync(path.join(dir, 'ranking.json'), JSON.stringify(scores, null, 2))
    console.log('Screened', scores.length - 1, 'challengers. Production kernel unchanged.')
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
