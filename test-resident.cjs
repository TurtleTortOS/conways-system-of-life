// Compare rendered resident frames, state after edits and replay after device loss.
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
async function test() {
  const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--use-angle=swiftshader', '--enable-features=Vulkan']
  })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(__dirname + '/index.html').href)
    await page.evaluate(async () => {
      const src = [tilePeriod, rasterBoard, metaTile, placeTiles, gpuRun, gpuRaster]
        .map((f) => f.toString())
        .join('\n')
      const url = URL.createObjectURL(
        new Blob(
          [
            src,
            `
        const run=gpuRun
        let uploads=0,reads=0
        gpuRun=async function(data,n,rule,steps,render){
          if(data)uploads++
          if(!render)reads++
          if(steps===7)throw Error('simulated loss '+uploads+' '+reads)
          return run(data,n,rule,steps,render)
        }
        ;(`,
            metaWorker.toString(),
            ')()'
          ],
          { type: 'text/javascript' }
        )
      )
      const send = (worker, data) =>
        new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => {
            if (data.gpuError) {
              if (!data.gpuError.includes('simulated loss 2 1')) reject(Error(data.gpuError))
            } else resolve(data)
          }
          worker.onerror = (e) => reject(Error(e.message))
          worker.postMessage(data)
        })
      const n = 256,
        canvas = new OffscreenCanvas(n, n),
        ctx = canvas.getContext('2d')
      const cpu = new Worker(url),
        gpu = new Worker(url)
      for (const [i, steps] of [0, 2, 3, 0, 1, 4, 7, 1].entries()) {
        const data = {
          ...(!i ? { kernel, n, rule: 6152, seed: 42 } : {}),
          steps,
          view: { width: n, height: n, size: n, x: 0, y: 0 },
          lines: i === 4 ? [[4, 8, 19, 15, true]] : []
        }
        const [a, b] = await Promise.all([send(cpu, data), send(gpu, { ...data, gpu: true })])
        if (a.t !== b.t || !!b.bitmap !== (i > 0 && i < 6)) throw Error('bad frame ' + i)
        let pixels = b.pixels
        if (b.bitmap) {
          ctx.drawImage(b.bitmap, 0, 0)
          b.bitmap.close()
          pixels = new Uint32Array(ctx.getImageData(0, 0, n, n).data.buffer)
        }
        const j = a.pixels.findIndex((v, j) => v !== pixels[j])
        if (j >= 0) throw Error('pixel mismatch frame ' + i + ' index ' + j)
      }
      cpu.terminate()
      gpu.terminate()
      URL.revokeObjectURL(url)
    })
    console.log('Resident frames, edits and fallback matched CPU')
  } finally {
    await browser.close()
  }
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
