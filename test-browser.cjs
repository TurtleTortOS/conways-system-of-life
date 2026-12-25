const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const path = require('node:path')

async function test() {
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  try {
    const p = await browser.newPage()
    const errors = []
    p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(pathToFileURL(path.join(__dirname, 'index.html')).href)
    const set = async (id, value) => {
      await p.fill('#' + id, String(value))
      await p.press('#' + id, 'Tab')
    }
    const checkChart = async () => {
      const result = await p.evaluate(() => {
        const rows = Array.from($('legend').children)
        const counts = rows.map((row) =>
          Number(row.querySelector('b').textContent.replace(/\D/g, ''))
        )
        const total = counts.reduce((sum, count) => sum + count, 0)
        const done = Number($('progress').value.split(' / ')[0].replace(/\D/g, ''))
        const pages = $('scope').value !== 'page'
        const gradient = $('pie').style.background
        return {
          visible: !$('breakdown').hidden,
          slices: rows.length,
          total,
          done,
          painted:
            counts.filter(Boolean).length === 1 ? !!gradient : gradient.includes('conic-gradient'),
          correct: rows.every((row, i) => {
            const pct = (counts[i] * 100) / total
            const label = row.querySelector('output').value
            return (
              (pages || counts[i] === kinds.reduce((a, k) => a + (k === i + 1), 0)) &&
              (label === '<0.1%' ? pct > 0 && pct < 0.1 : Math.abs(parseFloat(label) - pct) < 0.051)
            )
          })
        }
      })
      assert.ok(result.visible && result.painted && result.correct, JSON.stringify(result))
      assert.equal(result.slices, 4)
      assert.equal(result.total, result.done)
    }
    const run = async () => {
      await p.click('#run')
      await p.waitForFunction(() => !workers.length, null, { timeout: 120000 })
      const progress = await p.innerText('#progress')
      console.log(progress)
      assert.match(progress, /generations/)
      await checkChart()
    }
    await p.click('#expand')
    const original = await p.inputValue('#code')
    await p.click('#zoomIn')
    const pos = await p.locator('#board').boundingBox()
    await p.mouse.move(500, 300)
    await p.mouse.down()
    await p.mouse.move(550, 340)
    await p.mouse.up()
    assert.equal((await p.locator('#board').boundingBox()).x, pos.x + 50)
    assert.equal(await p.inputValue('#code'), original)
    await p.click('#fit')
    await p.click('#pen')
    await p.click('#board', { position: { x: 5, y: 5 } })
    assert.notEqual(await p.inputValue('#code'), original)
    await p.click('#step')
    await p.keyboard.press('Escape')
    assert.equal(
      await p.evaluate(() => generation === 1 && board.parentNode === $('boardView')),
      true
    )
    await set('size', 4)
    await p.selectOption('#pattern', 'Blinker')
    const source = await p.inputValue('#code')
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.click('#useBoard')
    await p.click('#launchTiles')
    await p.waitForFunction(() => $('microInfo').value.startsWith('0 ticks'))
    await p.click('#microStep')
    await p.waitForFunction(() => $('microInfo').value.startsWith('1 tick'))
    await p.click('#exitMap')
    assert.equal(await p.inputValue('#code'), source)
    await set('size', 24)
    await p.click('#clear')
    await p.click('#board', { position: { x: 3, y: 3 } })
    assert.equal(await p.inputValue('#code'), '24-1')
    await p.click('#board', { position: { x: 3, y: 3 } })
    assert.equal(await p.inputValue('#code'), '24-0')
    await set('code', '32-' + 'f'.repeat(256))
    assert.equal(await p.evaluate(() => rows.every((x) => x === 0xffffffff)), true)
    await p.selectOption('#pattern', 'Glider')
    const code = await p.inputValue('#code')
    await p.evaluate(() => (location.hash = '24-1/2/32'))
    await p.waitForFunction(() => rule === 2 && initial[0] === 1)
    await p.evaluate((code) => (location.hash = code + '/6152/128'), code)
    await p.waitForFunction(() => rule === 6152 && initial.length === 32)
    assert.equal(await p.inputValue('#code'), code)
    await set('seed', 42)
    await p.click('#play')
    await p.waitForFunction(() => generation >= 2)
    await p.press('#speed', 'End')
    await p.waitForFunction(() => generation > 1000)
    await p.click('#play')
    await p.click('#reset')
    await p.click('#step')
    assert.equal(await p.innerText('#generation'), 'Generation 1')
    await set('size', 2048)
    assert.equal(await p.inputValue('#code'), 'r2048-42')
    assert.ok(
      await p.evaluate(() => {
        const original = initial.slice()
        return loadCode('r2048-42') && initial.every((row, i) => row === original[i])
      })
    )
    await p.selectOption('#pattern', 'Glider')
    await p.click('#jump')
    await p.waitForFunction(() => generation === 1024)
    assert.equal(
      await p.evaluate(() => {
        const result = playback.snapshot()
        playback.load(initial)
        playback.advance(rule, 1024)
        return playback.snapshot().every((word, i) => word === result[i])
      }),
      true
    )
    await p.selectOption('#strategy', 'sparse')
    await p.click('#play')
    await p.waitForFunction(() => generation > 1200)
    await p.click('#reset')
    assert.equal(await p.evaluate(() => generation), 0)
    await p.selectOption('#strategy', 'auto')
    await p.selectOption('#pattern', 'otca-off')
    assert.equal(await p.inputValue('#code'), 'otca-off')
    await p.selectOption('#pattern', 'otca')
    assert.equal(await p.inputValue('#code'), 'otca')
    assert.ok(
      await p.evaluate(
        () =>
          rule === 6152 &&
          rows.reduce((sum, r) => sum + r.toString(2).replace(/0/g, '').length, 0) === 64679
      )
    )
    await p.click('#board', { position: { x: 3, y: 3 } })
    assert.equal(await p.isDisabled('#copy'), true)
    assert.equal(await p.inputValue('#code'), '')
    const download = p.waitForEvent('download')
    await p.click('#saveBoard')
    const file = await (await download).path()
    const beforeFile = await p.evaluate(() => {
      window.saved = initial.slice()
      return packBoard().length
    })
    assert.equal(beforeFile, 524299)
    await p.click('#clear')
    await p.click('#board', { position: { x: 3, y: 3 } })
    assert.match(await p.inputValue('#code'), /^s2048-/)
    await p.setInputFiles('#boardFile', file)
    await p.waitForFunction(() => $('fileStatus').value === 'Loaded')
    assert.ok(await p.evaluate(() => initial.every((r, i) => r === window.saved[i])))
    await p.click('#step')
    assert.equal(
      await p.evaluate(() => !!wideRun && generation === 1 && board.width === 2048),
      true
    )
    await p.selectOption('#boardZoom', '8×')
    assert.equal(await p.evaluate(() => board.clientWidth > $('boardView').clientWidth * 7), true)
    await p.fill('#speed', '1')
    await set('size', 64)
    await set('seed', '99999999999999999999999')
    await p.click('#clear')
    await p.click('#play')
    await p.waitForFunction(() => generation > 1)
    const before = await p.evaluate(() => generation)
    await p.click('#board', { position: { x: 3, y: 3 } })
    assert.equal(await p.evaluate(() => !!timer && initial[0] === 1n), true)
    await p.waitForFunction((g) => generation > g, before)
    await p.click('#play')
    assert.equal(await p.inputValue('#code'), '64-1')
    await p.click('#modeButtons button[value=boards]')
    await p.click('#scopeButtons button[value=sample]')
    await set('limit', 2)
    await set('percent', '1e-10')
    await p.click('#run')
    await p.waitForFunction(() => kinds.some(Boolean))
    await p.click('#run')
    assert.match(await p.innerText('#progress'), /WASM ×/)
    await p.click('#modeButtons button[value=rules]')
    await set('seed', 42)
    await set('size', 4)
    await p.click('#modeButtons button[value=boards]')
    await set('limit', 8)
    await run()
    assert.equal(
      await p.evaluate(() => {
        const seen = new Set()
        for (let id = 0; id < 65536; id++) {
          const input = configuration(seeded, BigInt(id), new Uint32Array(4))
          seen.add(input.reduce((code, row) => code * 16 + row, 0))
          const [kind, t] = sim.classify(input, rule, 8)
          if (kind !== kinds[id] || t !== times[id]) throw Error('board ' + id)
        }
        return seen.size
      }),
      65536
    )
    await p.selectOption('#view', 'Resolution time')
    assert.equal(await p.evaluate(() => times.slice(0, 65536).every((t) => t > 0 && t <= 8)), true)
    await p.selectOption('#filter', 'Static')
    await p.selectOption('#filter', 'All outcomes')
    await p.selectOption('#view', 'Outcome')
    await p.evaluate(() => {
      const original = map.style.width
      for (const width of [215, 256, 650]) {
        map.style.width = width + 'px'
        const box = map.getBoundingClientRect()
        for (const fraction of [0.01, 0.5, 0.99]) {
          const id = index({
            clientX: box.left + ((10 + fraction) * box.width) / map.width,
            clientY: box.top + ((20 + fraction) * box.height) / map.height
          })
          if (id !== 10 + 20 * map.width) throw Error('Scaled map selection at ' + width + 'px')
        }
      }
      map.style.width = original
    })
    await p.click('#map', { position: { x: 12, y: 14 } })
    assert.equal(await p.innerText('#notation'), 'B3/S23')
    await set('size', 5)
    await set('limit', 1)
    await p.click('#scopeButtons button[value=all]')
    await run()
    assert.equal(await p.inputValue('#page'), '128')
    assert.equal(
      await p.evaluate(() =>
        Array.from($('legend').querySelectorAll('b')).reduce(
          (s, x) => s + Number(x.textContent.replace(/\D/g, '')),
          0
        )
      ),
      2 ** 25
    )
    await p.click('#scopeButtons button[value=sample]')
    await set('percent', 0)
    assert.equal(await p.isDisabled('#run'), true)
    await set('percent', 1)
    await run()
    assert.equal(
      await p.evaluate(
        () => page === 2n && sampledIds.length === 335544 - 262144 && $('bar').value === 1
      ),
      true
    )
    assert.equal(
      await p.evaluate(() =>
        sampledIds.every((id, i) => {
          const j = offset + BigInt(i)
          return (
            id >= (j * space()) / target() &&
            id < ((j + 1n) * space()) / target() &&
            sim.classify(configuration(seeded, mapId(i), new Uint32Array(5)), rule, 1)[0] ===
              kinds[i]
          )
        })
      ),
      true
    )
    await set('percent', '1e-8')
    await run()
    assert.equal(await p.evaluate(() => sampledIds.length), 1)
    await set('size', 32)
    await p.click('#scopeButtons button[value=sample]')
    await set('percent', '1e-305')
    await run()
    assert.equal(await p.evaluate(() => new Set(sampledIds).size), 17)
    await p.click('#scopeButtons button[value=all]')
    assert.equal(await p.evaluate(() => target() === 1n << 1024n), true)
    await p.click('#run')
    await p.waitForFunction(() => $('bar').value > 0)
    await p.click('#run')
    await checkChart()
    await p.click('#scopeButtons button[value=page]')
    await set('page', '9'.repeat(305))
    assert.equal(await p.evaluate(() => page === pageCount), true)
    await run()
    assert.equal(
      await p.evaluate(() => {
        for (const id of [0, 1, 255, 256, 511, 65536, 262143]) {
          const input = configuration(seeded, mapId(id), new Uint32Array(32))
          if (sim.classify(input, rule, 1)[0] !== kinds[id]) return false
        }
        return true
      }),
      true
    )
    await p.click('#modeButtons button[value=rules]')
    await run()
    assert.equal(await p.evaluate(() => kinds.every(Boolean)), true)
    await set('limit', 10000)
    assert.equal(await p.isVisible('#pie'), false)
    await p.click('#run')
    await p.waitForSelector('#pie', { state: 'visible' })
    await p.click('#run')
    await checkChart()
    await p.setViewportSize({ width: 360, height: 780 })
    assert.equal(await p.evaluate(() => document.body.scrollWidth <= innerWidth), true)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
