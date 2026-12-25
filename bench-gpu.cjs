// Run against the bundled GPU kernel. Includes upload, dispatch and readback.
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
async function benchmark() {
  const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan']
  })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(__dirname + '/index.html').href)
    const results = await page.evaluate(async () => {
      const adapter = await navigator.gpu?.requestAdapter()
      if (!adapter) throw Error('No WebGPU adapter')
      const { vendor, architecture, description, isFallbackAdapter } = adapter.info
      if (isFallbackAdapter || /swiftshader|llvmpipe/i.test(architecture + description))
        throw Error('Software adapter, skipping hardware benchmark')
      const samples = []
      for (const n of [2048, 8192]) {
        const data = new Uint32Array((n * n) / 32)
        let seed = 42
        for (let i = 0; i < data.length; i++)
          data[i] = seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        for (const steps of [1, 8, 32, 64]) {
          await gpuRun(data, n, 6152, steps)
          const times = []
          for (let i = 0; i < 7; i++) {
            const start = performance.now()
            await gpuRun(data, n, 6152, steps)
            times.push(performance.now() - start)
          }
          const medianMs = times.sort((a, b) => a - b)[3]
          samples.push({
            n,
            steps,
            medianMs,
            billionCellsPerSecond: (n * n * steps) / (medianMs * 1e6)
          })
        }
      }
      return { vendor, architecture, description, samples }
    })
    console.log(results)
  } finally {
    await browser.close()
  }
}
benchmark().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
