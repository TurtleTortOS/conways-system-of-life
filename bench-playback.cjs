// bench-playback.cjs — user-visible CPU vs GPU rendered playback benchmark.
// Runs against the existing bundled index.html (no build). Measures wall-clock
// generations/sec during actual rendered playback at max speed, with warmup,
// same seed for both backends, and verifies the active backend each run.
//
// Scenarios:
//   dense-2048   2048×2048 seeded random board, simulator panel (#play)
//   direct-8192  8192×8192 direct board in map mode (#microPlay)
//   otca-8       8×8 OTCA metapixel (default glider tiles) in map mode
//
// Launch: headed Chromium on X11 with Vulkan (RX 7900 XTX / RADV).
//   --ozone-platform=x11 --enable-features=Vulkan --use-angle=vulkan
//
// Usage: node bench-playback.cjs

const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const path = require('node:path')

const WARMUP_MS = 3000
const TIMED_MS = 5000
const INDEX = path.join(__dirname, 'index.html')

const LAUNCH_ARGS = [
  '--ozone-platform=x11',
  '--enable-features=Vulkan',
  '--use-angle=vulkan',
  '--enable-unsafe-webgpu',
  '--no-first-run',
  '--no-default-browser-check'
]

function fmt(n) {
  return n.toLocaleString('en-US')
}

async function gpuAdapterInfo(page) {
  return page.evaluate(async () => {
    if (!navigator.gpu) return null
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return null
    const { vendor, architecture, device, description, isFallbackAdapter } = adapter.info || {}
    return { vendor, architecture, device, description, isFallbackAdapter }
  })
}

// Measure rendered playback: set max speed, start, warmup, time a window, stop.
// Requires window.__readGen() to be defined in the page beforehand.
// Uses in-page .click() for reliability inside modal dialogs.
// mapMode=true reads backend from #diagnostics (map) instead of #backend (simulator).
async function measurePlayback(page, { playBtn, boardN, label, mapMode }) {
  await page.evaluate(() => speed(Infinity))
  await page.evaluate((btn) => document.getElementById(btn).click(), playBtn)
  await page.waitForTimeout(WARMUP_MS)
  const start = await page.evaluate(() => ({
    t: performance.now(),
    g: window.__readGen(),
    info: document.getElementById('microInfo')?.value || ''
  }))
  await page.waitForTimeout(TIMED_MS)
  const end = await page.evaluate(() => ({
    t: performance.now(),
    g: window.__readGen(),
    info: document.getElementById('microInfo')?.value || ''
  }))
  await page.evaluate((btn) => document.getElementById(btn).click(), playBtn)
  const gens = end.g - start.g
  const ms = end.t - start.t
  const info = await page.evaluate((mapMode) => {
    const d = document.getElementById('diagnostics')
    const b = document.getElementById('backend')
    return {
      backend: mapMode ? (d ? d.value : null) : b ? b.value : null,
      diagnostics: d ? d.value : null,
      gpuEnabled: typeof gpuEnabled === 'function' ? gpuEnabled() : null
    }
  }, mapMode)
  return {
    label,
    gens,
    ms: Math.round(ms),
    genPerSec: Math.round((gens * 1000) / ms),
    cellsPerSec: Math.round((boardN * boardN * gens) / (ms / 1000)),
    startInfo: start.info,
    endInfo: end.info,
    ...info
  }
}

async function runDense2048(page, engine) {
  await page.goto(pathToFileURL(INDEX).href + '#r2048-42/6152/2049')
  await page.waitForFunction(
    () => typeof playback !== 'undefined' && playback && typeof wideRun !== 'undefined' && wideRun
  )
  await page.evaluate((e) => selectEngine(e === 'gpu'), engine)
  await page.evaluate(() => {
    window.__readGen = () => generation
  })
  const result = await measurePlayback(page, {
    playBtn: 'play',
    boardN: 2048,
    label: 'dense-2048/' + engine,
    mapMode: false
  })
  if (engine === 'gpu') result.adapter = await gpuAdapterInfo(page)
  return result
}

async function runDirect8192(page, engine) {
  await page.goto(pathToFileURL(INDEX).href)
  await page.waitForFunction(() => typeof kernel !== 'undefined' && kernel)
  await page.evaluate((e) => selectEngine(e === 'gpu'), engine)
  await page.evaluate(() => openMap(null, 8192))
  await page.waitForFunction(
    () => document.getElementById('focus').open && typeof metaSession !== 'undefined' && metaSession
  )
  await page.waitForFunction(
    () => /Generation 0/.test(document.getElementById('microInfo').value),
    null,
    { timeout: 30000 }
  )
  await page.evaluate(() => {
    window.__readGen = () => {
      const m = /^(?:Generation )?([\d,]+)/.exec(document.getElementById('microInfo').value)
      return m ? Number(m[1].replace(/,/g, '')) : 0
    }
  })
  const result = await measurePlayback(page, {
    playBtn: 'microPlay',
    boardN: 8192,
    label: 'direct-8192/' + engine,
    mapMode: true
  })
  if (engine === 'gpu') result.adapter = await gpuAdapterInfo(page)
  await page.evaluate(() => exitMap())
  return result
}

async function runOtca8(page, engine) {
  await page.goto(pathToFileURL(INDEX).href)
  await page.waitForFunction(() => typeof kernel !== 'undefined' && kernel)
  await page.evaluate((e) => selectEngine(e === 'gpu'), engine)
  await page.evaluate(() => {
    openMap()
    document.getElementById('mapOTCA').click()
  })
  await page.waitForSelector('#tileEditor[open]')
  await page.evaluate(() => document.getElementById('launchTiles').click())
  await page.waitForFunction(
    () => document.getElementById('focus').open && typeof metaSession !== 'undefined' && metaSession
  )
  await page.waitForFunction(
    () => /ticks?/.test(document.getElementById('microInfo').value),
    null,
    { timeout: 60000 }
  )
  await page.evaluate(() => {
    window.__readGen = () => {
      const m = /^(?:Generation )?([\d,]+)/.exec(document.getElementById('microInfo').value)
      return m ? Number(m[1].replace(/,/g, '')) : 0
    }
  })
  const result = await measurePlayback(page, {
    playBtn: 'microPlay',
    boardN: 16384,
    label: 'otca-8/' + engine,
    mapMode: true
  })
  if (engine === 'gpu') result.adapter = await gpuAdapterInfo(page)
  await page.evaluate(() => exitMap())
  return result
}

async function main() {
  const browser = await chromium.launch({ headless: false, args: LAUNCH_ARGS })
  const results = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => console.error('PAGE ERROR:', e.message))

    // Verify WebGPU is on hardware (not SwiftShader) before starting.
    await page.goto(pathToFileURL(INDEX).href)
    const adapter = await gpuAdapterInfo(page)
    console.error('WebGPU adapter:', JSON.stringify(adapter))
    if (!adapter) throw Error('No WebGPU adapter — cannot run GPU benchmarks')
    if (
      adapter.isFallbackAdapter ||
      /swiftshader|llvmpipe/i.test((adapter.architecture || '') + (adapter.description || ''))
    )
      throw Error(
        'Software adapter detected — refusing to benchmark GPU on ' + JSON.stringify(adapter)
      )

    for (const engine of ['cpu', 'gpu']) {
      console.error(`\n=== ${engine.toUpperCase()} ===`)
      results.push(await runDense2048(page, engine))
      console.error('  dense-2048 done')
      results.push(await runDirect8192(page, engine))
      console.error('  direct-8192 done')
      results.push(await runOtca8(page, engine))
      console.error('  otca-8 done')
    }
  } finally {
    await browser.close()
  }

  console.log('\n========================================')
  console.log('  CPU vs GPU rendered playback benchmark')
  console.log(`  warmup=${WARMUP_MS}ms timed=${TIMED_MS}ms max-speed same-seed`)
  console.log('========================================\n')
  const byScenario = {}
  for (const r of results) {
    const [scenario, engine] = r.label.split('/')
    byScenario[scenario] ??= {}
    byScenario[scenario][engine] = r
  }
  for (const [scenario, engines] of Object.entries(byScenario)) {
    const cpu = engines.cpu,
      gpu = engines.gpu
    console.log(`--- ${scenario} ---`)
    for (const [engine, r] of Object.entries(engines)) {
      const adapter = r.adapter
        ? ` [${r.adapter.architecture || r.adapter.description || '?'}]`
        : ''
      console.log(
        `  ${engine.toUpperCase().padEnd(4)} ${fmt(r.genPerSec).padStart(12)} gen/s  ${fmt(r.cellsPerSec).padStart(16)} cells/s  ` +
          `(${fmt(r.gens)} gens in ${r.ms}ms)  backend=${r.backend || '?'}${adapter}`
      )
      if (r.gens === 0) console.log(`       start="${r.startInfo}" end="${r.endInfo}"`)
    }
    if (cpu && gpu && cpu.genPerSec > 0) {
      console.log(`  GPU speedup: ${(gpu.genPerSec / cpu.genPerSec).toFixed(2)}×`)
    }
    if (gpu && !gpu.gpuEnabled)
      console.log('  WARNING: GPU run reports gpuEnabled()=false — likely fell back to CPU!')
    if (cpu && cpu.gpuEnabled)
      console.log('  WARNING: CPU run reports gpuEnabled()=true — backend mismatch!')
    console.log()
  }
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
