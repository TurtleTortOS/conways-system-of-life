const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
async function test() {
  const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--enable-features=Vulkan']
  })
  try {
    const p = await browser.newPage()
    const errors = []
    p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(pathToFileURL(__dirname + '/index.html').href)
    await p.evaluate(async () => {
      let seed = 123
      for (const n of [4, 24, 31, 32, 33, 64, 129, 2049]) {
        const stride = Math.ceil(n / 32)
        const data = new Uint32Array(n * stride)
        for (let i = 0; i < data.length; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          data[i] = seed & ((i + 1) % stride ? 0xffffffff : 0xffffffff >>> ((32 - (n % 32)) % 32))
        }
        for (const [rule, steps] of [
          [6152, 3],
          [131073, 2],
          [89531, 1]
        ]) {
          const result = await gpuRun(data.slice(), n, rule, steps)
          const ref = life(n)
          ref.setRule(rule)
          let a = blank(n),
            b = blank(n)
          for (let y = 0; y < n; y++) {
            if (n <= 32) a[y] = data[y]
            else
              for (let j = stride - 1; j >= 0; j--)
                a[y] = (a[y] << 32n) | BigInt(data[y * stride + j])
          }
          for (let t = 0; t < steps; t++) {
            ref.step(a, b)
            ;[a, b] = [b, a]
          }
          for (let i = 0; i < data.length; i++) {
            const row = a[Math.floor(i / stride)]
            const expected =
              n <= 32 ? row : Number((row >> BigInt((i % stride) * 32)) & 0xffffffffn)
            if (result[i] !== expected)
              throw Error(JSON.stringify({ n, rule, steps, i, expected, got: result[i] }))
          }
        }
      }
    })
    console.log('WebGPU packed torus parity passed')
    await p.click('#gpuMode')
    await p.click('#step')
    await p.waitForFunction(() => generation === 1)
    assert.ok(await p.evaluate(() => gpuEnabled()))
    await p.click('#expand')
    await p.click('#cpuMode')
    assert.ok(!(await p.evaluate(() => gpuEnabled())))
    await p.click('#gpuMode')
    await p.click('#play')
    await p.waitForFunction(() => generation > 2)
    await p.click('#play')
    await p.click('#exitMap')
    await p.fill('#size', '2049')
    await p.press('#size', 'Enter')
    await p.waitForFunction(() => $('microInfo').value.includes('Generation 0'))
    await p.click('#microStep')
    await p.waitForFunction(() => $('microInfo').value.includes('Generation 1'))
    assert.ok(await p.evaluate(() => gpuEnabled()))
    await p.click('#exitMap')
    await p.click('#cpuMode')
    await p.click('#gpuMode')
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.click('#blankTiles')
    await p.click('#launchTiles')
    await p.waitForFunction(() => $('microInfo').value.includes('0 ticks'))
    await p.click('[aria-label="Birth 0"]')
    await p.click('#microStep')
    await p.waitForFunction(() => $('microInfo').value.includes('1 tick'))
    await p.click('#lifeRule')
    assert.equal(await p.textContent('#notation'), 'B3/S23')
    assert.ok(await p.evaluate(() => gpuEnabled()))
    await p.click('#exitMap')
    await p.evaluate(() => {
      gpuRun = async function gpuRun() {
        throw Error('test device loss')
      }
    })
    await p.click('#expand')
    await p.click('#mapOTCA')
    await p.click('#blankTiles')
    await p.click('#launchTiles')
    await p.waitForFunction(() => $('microInfo').value.includes('0 ticks'))
    await p.click('#microStep')
    await p.waitForFunction(() => $('microInfo').value.includes('1 tick'))
    assert.ok(!(await p.evaluate(() => gpuEnabled())))
    assert.match(await p.textContent('#diagnostics'), /WASM/)
    await p.click('#exitMap')
    for (const value of await p
      .locator('#pattern optgroup option')
      .evaluateAll((nodes) => nodes.map((o) => o.value))) {
      await p.selectOption('#pattern', value)
      assert.ok(await p.evaluate(() => rows.some(Boolean) && generation === 0 && rule === 6152))
    }
    await p.evaluate(() => Object.defineProperty(navigator, 'gpu', { value: undefined }))
    await p.click('#gpuMode')
    assert.equal(await p.getAttribute('#cpuMode', 'aria-pressed'), 'true')
    assert.match(await p.textContent('#gpuNote'), /navigator.gpu is undefined/)
    assert.match(await p.textContent('#gpuNote'), /unavailable/)
    assert.deepEqual(errors, [])
    console.log('Simulator, map and library passed')
  } finally {
    await browser.close()
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
