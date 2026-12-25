const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
async function test() {
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  try {
    const p = await browser.newPage()
    p.on('pageerror', console.error)
    await p.goto(pathToFileURL(__dirname + '/index.html').href)
    const size = async (n) => {
      await p.fill('#size', String(n))
      await p.press('#size', 'Enter')
    }
    const info = (text) => p.waitForFunction((s) => $('microInfo').value.includes(s), text)
    async function checkCpuInfo() {
      await p.click('#cpuReadout > button')
      assert.ok(await p.isVisible('#cpuInfo'))
      assert.match(await p.textContent('#workerNote'), /Browser reports/)
      await p.click('#cpuInfo button')
      assert.ok(!(await p.isVisible('#cpuInfo')))
    }
    await checkCpuInfo()
    assert.equal(await p.locator('#effects input:checked').count(), 0)
    assert.equal(await p.evaluate(() => formatRate(1e9)), '1.00B cells/s')
    for (const n of [8, 65, 129]) {
      await size(n)
      await p.selectOption('#pattern', 'Blinker')
      await p.check('#forecast')
      const inspect = () =>
        p.evaluate(() => {
          const n = rows.length,
            s = board.width / n,
            x = Math.floor((n - 3) / 2),
            y = Math.floor((n - 1) / 2)
          const pixel = (a, b, d) =>
            board
              .getContext('2d')
              .getImageData(a * s + d, b * s + d, 1, 1)
              .data.join()
          const center = Math.floor(s / 2)
          return [
            generation,
            pixel(x, y, 0),
            pixel(x, y, center),
            pixel(x + 1, y - 1, 0),
            pixel(x + 1, y - 1, center)
          ]
        })
      const [g, live, death, dead, birth] = await inspect()
      assert.equal(g, 0)
      assert.notEqual(live, dead)
      assert.equal(death, dead)
      assert.equal(birth, live)
      await p.click('#step')
      assert.deepEqual(await inspect(), [1, dead, live, live, dead])
      await p.uncheck('#forecast')
    }
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.click('#launchTiles')
    await info('0 ticks')
    await p.click('#mapOTCA')
    assert.match(await p.textContent('#tileSummary'), /^5 ON/)
    await p.click('#cancelTiles')
    assert.ok(await p.isVisible('#settings #rules'))
    await p.click('#microClear')
    await p.click('[aria-label="Birth 0"]')
    await p.click('#microStep')
    await info('1 tick')
    await p.waitForFunction(() => {
      const c = $('micro')
      return c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data[0] === 185
    })
    await p.click('#microPlay')
    await p.click('[aria-label="Survival 8"]')
    await p.waitForFunction(() => $('mapTotal').value.replace(/\D/g, '') > 2 * 16384 ** 2)
    await p.click('#microPlay')
    await p.click('#simMap')
    assert.equal(await p.textContent('#notation'), 'B3/S23')
    assert.ok(!(await p.isChecked('[aria-label="Birth 0"]')))
    assert.ok(await p.isVisible('#stage #board'))
    await p.click('#exitMap')
    await p.reload()
    const original = await p.inputValue('#code')
    assert.ok(!(await p.isVisible('#mapOTCA')))
    const diagnostics = await p.textContent('#diagnostics')
    assert.match(diagnostics, /CPU threads · 0 workers · SIMD available · JavaScript/)
    assert.deepEqual(
      await p.evaluate(() => {
        let time = 0
        performance.now = () => time
        try {
          const sample = rateCounter()
          time = 500
          sample(500, 1000)
          time = 1000
          sample(0, 2000)
          return [$('cellRate').value, $('cellSustained').value]
        } finally {
          delete performance.now
          meter()
        }
      }),
      ['0 cells/s', '3.00K cells/s']
    )
    await p.click('#expand')
    await p.click('#mapOTCA')
    assert.equal(await p.inputValue('#tileSide'), '8')
    assert.ok(!(await p.isVisible('#tileWarning')))
    await p.selectOption('#tileSide', '9')
    assert.ok(await p.isVisible('#tileWarning'))
    await p.selectOption('#tileSide', '4')
    await p.click('#blankTiles')
    const cells = p.locator('#tileGrid button')
    await cells.nth(0).click()
    assert.match(await p.textContent('#tileSummary'), /^1 ON/)
    await cells.nth(0).click()
    await cells.nth(15).press('Space')
    const box = await p.locator('#tileGrid').boundingBox()
    await p.mouse.move(box.x + box.width / 8, box.y + (box.height * 3) / 8)
    await p.mouse.down()
    await p.mouse.move(box.x + (box.width * 5) / 8, box.y + (box.height * 3) / 8)
    await p.mouse.up()
    assert.match(await p.textContent('#tileSummary'), /^4 ON/)
    await p.evaluate(() => {
      const launch = openMap
      openMap = (source) => {
        window.selection = Array.from(source)
        launch(source)
      }
    })
    await p.click('#launchTiles')
    await info('0 ticks')
    assert.deepEqual(await p.evaluate(() => window.selection), [0, 7, 0, 8])
    await p.click('#exitMap')
    assert.equal(await p.inputValue('#code'), original)
    const mobile = await browser.newPage({ hasTouch: true, viewport: { width: 360, height: 780 } })
    await mobile.goto(p.url())
    await p.reload()
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.selectOption('#tileSide', '4')
    await p.click('#blankTiles')
    await p.click('#launchTiles')
    await info('Repeating')
    await p.click('#microClear')
    await p.click('#pen')
    await p.click('#surface')
    await p.waitForFunction(() => {
      const c = $('micro'),
        pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height)
      return (
        !$('microInfo').value.includes('Repeating') &&
        new Uint32Array(pixels.data.buffer).filter((v) => v === 0xff79f8b9).length === 1
      )
    })
    await p.click('#exitMap')
    await mobile.tap('#expand')
    await mobile.tap('#mapOTCA')
    await mobile.selectOption('#tileSide', '32')
    await mobile.tap('#blankTiles')
    await mobile.locator('#tileGrid button').last().tap()
    assert.match(await mobile.textContent('#tileSummary'), /^1 ON/)
    await mobile.evaluate(() => {
      openMap = (s) => (window.lastTile = s[31])
    })
    await mobile.tap('#launchTiles')
    assert.equal(await mobile.evaluate(() => window.lastTile), 2147483648)
    await mobile.close()
    await p.reload()
    await size(65537)
    assert.equal(await p.getAttribute('#size', 'aria-invalid'), 'true')
    assert.match(await p.textContent('#sizeNote'), /65,536/)
    assert.equal(await p.inputValue('#code'), original)
    await p.fill('#rate', '17')
    await p.press('#rate', 'Tab')
    assert.equal(await p.evaluate(() => rate), 17)
    await p.click('#maxSpeed')
    assert.equal(await p.inputValue('#rate'), '')
    await p.click('#maxSpeed')
    assert.equal(await p.inputValue('#rate'), '17')
    await p.click('#play')
    await p.waitForFunction(() => $('cellRate').value !== '0 cells/s')
    assert.notEqual(await p.textContent('#cellSustained'), '0 cells/s')
    await p.click('#expand')
    assert.ok(await p.isVisible('#focusTop #diagnostics'))
    assert.equal(await p.evaluate(() => $('mapRate').value === $('cellRate').value), true)
    await p.click('#exitMap')
    await p.click('#play')
    for (const n of process.argv.includes('--full') ? [2049, 65536] : [2049]) {
      await size(n)
      await info('Generation 0')
      assert.ok(await p.isVisible('#pen'))
      await p.click('#microStep')
      await info('Generation 1')
      assert.equal(await p.textContent('#mapTotal'), (n * n).toLocaleString())
      if (n === 2049) {
        await p.click('#cpuReadout > button')
        await p.selectOption('#workerCount', '16')
        assert.ok(await p.isVisible('#workerWarning'))
        assert.match(await p.textContent('#microInfo'), /Generation 1/)
        await p.click('#restartWorkers')
        await info('Generation 0')
        assert.match(await p.textContent('#diagnostics'), /16 workers/)
        await p.click('#microStep')
        await info('Generation 1')
        await p.click('#cpuReadout > button')
        await p.selectOption('#workerCount', '0')
        await p.click('#restartWorkers')
        await info('Generation 0')
        assert.match(await p.textContent('#diagnostics'), /1 worker ·/)
      }
      await p.click('#microClear')
      await info('Generation 0')
      assert.equal(await p.textContent('#mapTotal'), '0')
      await p.click('#pen')
      await p.click('#surface')
      await p.waitForFunction(() => {
        const c = $('micro'),
          ctx = c.getContext('2d')
        const pixels = ctx.getImageData(0, 0, c.width, c.height).data
        return new Uint32Array(pixels.buffer).some((v) => v === 0xff79f8b9)
      })
      await p.click('#microReset')
      await p.click('#microPlay')
      await p.waitForFunction(() => $('mapRate').value !== '0 cells/s')
      await p.click('#microReset')
      await info('Generation 0')
      await p.click('#exitMap')
      assert.equal(await p.inputValue('#code'), original)
      console.log(n + '² direct map passed')
    }
    await size(32)
    if (process.argv.includes('--full')) {
      await p.click('#expand')
      await p.click('#mapOTCA')
      await p.click('#useBoard')
      await p.click('#launchTiles')
      await info('0 ticks')
      assert.doesNotMatch(await p.textContent('#microInfo'), /Repeating/)
      await p.click('#microStep')
      await info('1 tick')
      assert.equal(await p.textContent('#mapTotal'), (65536 ** 2).toLocaleString())
      await p.click('#exitMap')
      console.log('32² nonrepeating OTCA map passed')
    }
    await p.click('#clear')
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.click('#useBoard')
    await p.click('#launchTiles')
    await info('Repeating')
    await checkCpuInfo()
    assert.match(
      await p.textContent('#diagnostics'),
      /1 worker · SIMD available · WASM adaptive tiles · Repeating 2,048²/
    )
    assert.match(await p.textContent('#mapTitle'), /65,536/)
    await p.click('#microStep')
    await info('1 tick')
    assert.equal(await p.textContent('#mapTotal'), (65536 ** 2).toLocaleString())
    await p.click('#exitMap')
    assert.equal(await p.textContent('#setup #diagnostics'), diagnostics)
    console.log('32² repeating OTCA map passed')
  } finally {
    await browser.close()
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
