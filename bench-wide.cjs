// node bench-wide.cjs [standalone index.html ...]
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const path = require('node:path')

async function benchmark() {
  const browser = await chromium.launch({ args: ['--disable-gpu'] })
  try {
    const page = await browser.newPage()
    const files =
      process.argv.length > 2 ? process.argv.slice(2) : [path.join(__dirname, 'index.html')]
    for (const file of files)
      for (const seed of ['r2048-42', 'otca']) {
        await page.goto(pathToFileURL(path.resolve(file)).href + '#' + seed + '/6152/2049')
        const results = await page.evaluate(async () => {
          const w = new WebAssembly.Instance(kernel).exports
          const data = new Uint32Array(w.memory.buffer, w.wideBuffer(0), 131072)
          let i = 0
          for (let row of initial)
            for (let j = 0; j < 64; j++) {
              data[i++] = Number(row & 0xffffffffn)
              row >>= 32n
            }
          function median(fn, n) {
            fn()
            const samples = Array.from({ length: n }, () => {
              const start = performance.now()
              fn()
              return performance.now() - start
            })
            return samples.sort((a, b) => a - b)[n >> 1]
          }
          const kernelMs = median(() => w.wideRun(2048, 6152, 200, 0), 5)
          const frameMs = median(() => {
            advance()
            draw()
          }, 9)
          reset()
          $('speed').value = 16
          $('speed').oninput()
          const start = performance.now()
          $('play').click()
          await new Promise((resolve) => setTimeout(resolve, 3000))
          pause()
          const elapsed = performance.now() - start
          return { kernelMs, frameMs, gensPerSecond: Math.round((1000 * generation) / elapsed) }
        })
        console.log(file, seed, results)
      }
  } finally {
    await browser.close()
  }
}
benchmark().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
