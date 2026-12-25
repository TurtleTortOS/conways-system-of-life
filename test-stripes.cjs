const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
async function main() {
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(__dirname + '/index.html').href)
    if (process.argv[2] === '--playback') {
      await page.fill('#size', '65536')
      await page.press('#size', 'Enter')
      await page.waitForFunction(() => $('microInfo').value.includes('Generation'))
      await page.click('#maxSpeed')
      console.log(
        await page.evaluate(async () => {
          const start = performance.now()
          $('microPlay').click()
          await new Promise((r) => setTimeout(r, 10000))
          const elapsed = performance.now() - start
          const generations = Number($('microInfo').value.split(' ')[1].replace(/\D/g, ''))
          $('microPlay').click()
          return {
            generations,
            elapsedMs: elapsed,
            logicalGcellsPerSecond: (generations * 65536 ** 2) / (elapsed * 1e6)
          }
        })
      )
      return
    }
    const results = await page.evaluate(async (bench) => {
      const url = URL.createObjectURL(
        new Blob(
          [
            tilePeriod.toString(),
            '\n',
            rasterBoard.toString(),
            '\n',
            metaTile.toString(),
            '\n',
            placeTiles.toString(),
            '\n(',
            metaWorker.toString(),
            ')()'
          ],
          { type: 'text/javascript' }
        )
      )
      function send(worker, data) {
        return new Promise((resolve, reject) => {
          worker.onmessage = (e) => resolve(e.data)
          worker.onerror = (e) => reject(Error(e.message))
          worker.postMessage(data)
        })
      }
      const result = []
      const view = { width: 720, height: 600, size: 600, x: 60, y: 0 }
      const init = { kernel, n: 1024, rule: 6152, seed: 42, view, steps: 0, lines: [] }
      const otca = {
        ...init,
        n: 8192,
        source: Uint32Array.of(0, 7, 0, 0),
        rle: [$('metaOff').textContent, $('metaOn').textContent]
      }
      if (bench === '--full') {
        const worker = stripePool(url, 8192, 8)
        try {
          await send(worker, otca)
          const frame = await send(worker, {
            steps: 70656,
            lines: [],
            view: { x: 0, y: 0, width: 1024, height: 1024, size: 1024 }
          })
          const rows = [0, 0, 0, 0]
          for (let y = 0; y < 4; y++)
            for (let x = 0; x < 4; x++) {
              let live = 0
              for (let j = 40; j < 216; j++)
                for (let i = 40; i < 216; i++) {
                  if (frame.pixels[(y * 256 + j) * 1024 + x * 256 + i] === 0xff79f8b9) live++
                }
              if (live > 100) rows[y] |= 1 << x
            }
          if (frame.t !== 70656 || rows.join() !== '2,2,2,0') throw Error('Wrong rotation ' + rows)
          return 'Eight workers rotated the blinker in 70,656 ticks'
        } finally {
          worker.terminate()
        }
      }
      if (bench === '--bench') {
        for (const config of [
          { ...init, n: 8192 },
          { ...init, n: 32768 },
          otca,
          { ...init, n: 65536 }
        ]) {
          for (const count of [1, 8, 12]) {
            const worker = count === 1 ? new Worker(url) : stripePool(url, config.n, count)
            try {
              await send(worker, config)
              const steps = config.n >= 32768 ? 4 : 32
              const times = []
              for (let i = 0; i < 11; i++) {
                const start = performance.now()
                await send(worker, { view, steps, lines: [] })
                if (i) times.push(performance.now() - start)
              }
              const ms = times.reduce((a, b) => a + b) / times.length
              result.push({
                n: config.n,
                otca: !!config.source,
                count,
                msPerStep: ms / steps,
                gcells: (config.n ** 2 * steps) / ms / 1e6
              })
            } finally {
              worker.terminate()
            }
          }
        }
        return result
      }
      for (const config of [init, { ...init, n: 1025 }, { ...init, n: 1031, rule: 98765 }, otca]) {
        const workers = [new Worker(url), stripePool(url, config.n, 3)]
        async function check(extra) {
          const [a, b] = await Promise.all(
            workers.map((w) => send(w, { steps: 0, lines: [], view, ...extra }))
          )
          const mismatch = a.pixels.findIndex((v, i) => v !== b.pixels[i])
          if (a.t !== b.t || mismatch !== -1)
            throw Error('Mismatch n=' + config.n + ' t=' + a.t + ' pixel=' + mismatch)
        }
        try {
          await check(config)
          await check({ steps: 1 })
          await check({
            steps: 19,
            view: { ...view, size: config.n, x: -49, y: -Math.floor(config.n / 3) + 26 }
          })
          await check({
            steps: 16,
            view: { ...view, size: config.n * 2.1, x: -10.1, y: -config.n * 0.7 + 33.2 }
          })
          if (!config.source) {
            const full = { width: config.n, height: config.n, size: config.n, x: 0, y: 0 }
            await check({ view: full })
            await check({
              reset: 'clear',
              lines: [
                [14, 333, 14, 340, true],
                [0, 0, 1023, 1023, true]
              ],
              view: full
            })
            await check({
              lines: [
                [14, 333, 14, 337, true],
                [14, 337, 14, 339, false]
              ],
              view: full
            })
            await check({ steps: 25, view: full })
            await check({ reset: 'reset', view: full })
          }
        } finally {
          workers.forEach((w) => w.terminate())
        }
      }
      URL.revokeObjectURL(url)
      return 'Stripe parity passed for random, OTCA, edge exchange, zoom, drawing and reset'
    }, process.argv[2])
    console.log(results)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
