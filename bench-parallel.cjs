// node bench-parallel.cjs [standalone index.html ...]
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
          const n = 2048,
            steps = 1024,
            chunk = 64,
            runs = 5
          if (!playback) throw Error('large playback unavailable')
          const snapshot = playback.snapshot()
          const pool = largePool(
            kernel,
            n,
            Math.min(16, Math.ceil(navigator.hardwareConcurrency / 2))
          )
          try {
            const single = new WebAssembly.Instance(kernel).exports
            const singleInput = new Uint32Array(
              single.memory.buffer,
              single.wideBuffer(0),
              snapshot.length
            )
            singleInput.set(snapshot)
            single.wideRun(n, 6152, steps, 0)
            const expected = new Uint32Array(
              single.memory.buffer,
              single.wideBuffer(steps & 1),
              snapshot.length
            ).slice()
            function median(values) {
              const sorted = values.slice().sort((a, b) => a - b)
              return sorted[sorted.length >> 1]
            }
            async function measure(sparse) {
              const samples = [],
                skips = []
              let last
              for (let run = 0; run < runs; run++) {
                let data = snapshot,
                  skipped = 0
                const start = performance.now()
                for (let done = 0; done < steps; done += chunk) {
                  const result = await pool.bands(data, chunk, sparse)
                  data = result.data
                  skipped += result.skipped
                }
                samples.push(performance.now() - start)
                skips.push(skipped)
                last = data
              }
              for (let i = 0; i < expected.length; i++) {
                if (last[i] !== expected[i])
                  throw Error('mismatch at ' + i + ': ' + last[i] + ' != ' + expected[i])
              }
              const ms = median(samples)
              return {
                medianMs: Math.round(ms * 10) / 10,
                cellPerSec: Math.round((n * n * steps) / (ms / 1000)),
                GcellPerSec: Math.round(((n * n * steps) / (ms * 1e6)) * 100) / 100,
                skippedCells: median(skips)
              }
            }
            return {
              dense: await measure(false),
              adaptive: await measure(true)
            }
          } finally {
            pool.close()
          }
        })
        console.log(file, seed, JSON.stringify(results))
      }
  } finally {
    await browser.close()
  }
}
benchmark().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
