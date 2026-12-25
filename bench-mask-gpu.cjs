// Single-dispatch dirty-flag benchmark. Each generation is exactly one compute
// dispatch: every 128x8 workgroup reads the persistent double-buffered dirty
// flags of its 3x3 tile neighborhood, skips all cell math when the neighborhood
// is clean (the stale destination words already hold the correct next state),
// and writes only its own flag of the next flag plane. No indirect dispatch and
// no activity readbacks during timing; the only readback is the final board,
// exactly like the resident gpuRun it is compared against.
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const { readFileSync } = require('node:fs')

async function benchmark() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan']
  })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(__dirname + '/index.html').href)
    const shader = readFileSync(__dirname + '/bench-mask-gpu.wgsl', 'utf8')
    const results = await page.evaluate(async (shader) => {
      const adapter = await navigator.gpu?.requestAdapter()
      if (!adapter) throw Error('No WebGPU adapter')
      const info = adapter.info || {}
      const description = [info.vendor, info.architecture, info.device, info.description]
        .filter(Boolean)
        .join(' ')
      if (adapter.isFallbackAdapter || /swiftshader|llvmpipe/i.test(description))
        throw Error('Software adapter, skipping hardware benchmark')
      const device = await adapter.requestDevice()
      if (!device) throw Error('No WebGPU device')
      const usage = GPUBufferUsage,
        mapRead = GPUMapMode.READ
      let pipelines = null,
        buffers = null

      async function scoped(callback) {
        device.pushErrorScope('validation')
        let value,
          failure = null
        try {
          value = await callback()
        } catch (error) {
          failure = error
        }
        let gpuError = null
        try {
          gpuError = await device.popErrorScope()
        } catch (error) {
          if (!failure) failure = error
        }
        if (failure) throw failure
        if (gpuError) throw new Error(gpuError.constructor.name + ' · ' + gpuError.message)
        return value
      }

      async function initialize() {
        if (pipelines) return
        pipelines = await scoped(async () => {
          const module = device.createShaderModule({ code: shader })
          if (typeof module.getCompilationInfo === 'function') {
            const compilation = await module.getCompilationInfo()
            const error = compilation.messages.find((message) => message.type === 'error')
            if (error)
              throw new Error('WGSL ' + error.lineNum + ':' + error.linePos + ' · ' + error.message)
          }
          return {
            main: device.createComputePipeline({
              layout: 'auto',
              compute: { module, entryPoint: 'main' }
            })
          }
        })
      }

      function destroyBuffers(old) {
        for (const buffer of [...old.storage, ...old.masks, old.readback, old.uniform])
          buffer.destroy()
      }

      async function allocate(n, words, tileCount) {
        const previous = buffers
        const bytes = words * 4,
          maskBytes = tileCount * 4
        const created = await scoped(async () => {
          const storage = [0, 1].map(() =>
            device.createBuffer({
              size: bytes,
              usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
            })
          )
          const masks = [0, 1].map(() =>
            device.createBuffer({
              size: maskBytes,
              usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
            })
          )
          const readback = device.createBuffer({
            size: bytes + maskBytes,
            usage: usage.MAP_READ | usage.COPY_DST
          })
          const uniform = device.createBuffer({ size: 32, usage: usage.UNIFORM | usage.COPY_DST })
          const bindGroups = [0, 1].map((parity) =>
            device.createBindGroup({
              layout: pipelines.main.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: uniform } },
                { binding: 1, resource: { buffer: masks[parity] } },
                { binding: 2, resource: { buffer: masks[1 - parity] } },
                { binding: 3, resource: { buffer: storage[parity] } },
                { binding: 4, resource: { buffer: storage[1 - parity] } }
              ]
            })
          )
          return { n, words, storage, masks, readback, uniform, bindGroups }
        })
        buffers = created
        if (previous) destroyBuffers(previous)
      }

      async function maskRun(data, n, rule, steps, stats) {
        if (!(data instanceof Uint32Array)) throw new TypeError('data must be a Uint32Array')
        if (!Number.isSafeInteger(n) || n < 128 || n % 128)
          throw new RangeError('n must be a positive multiple of 128')
        const stride = n / 32,
          words = n * stride,
          strips = n / 128,
          blocks = n / 8
        const tileCount = strips * blocks,
          bytes = words * 4,
          maskBytes = tileCount * 4
        if (!Number.isSafeInteger(words) || data.length !== words)
          throw new RangeError('packed board size does not match n')
        if (!Number.isInteger(rule) || rule < 0 || rule > 0x3ffff)
          throw new RangeError('rule must be an 18-bit integer')
        if (!Number.isSafeInteger(steps) || steps < 0 || steps > 1024)
          throw new RangeError('steps must be between 0 and 1024')
        if (steps === 0) return { data: data.slice(), dirtyTilePercent: null }
        const limits = device.limits
        if (
          bytes > limits.maxBufferSize ||
          bytes > limits.maxStorageBufferBindingSize ||
          maskBytes > limits.maxStorageBufferBindingSize
        )
          throw new RangeError('board exceeds WebGPU buffer limits')
        if (
          strips > limits.maxComputeWorkgroupsPerDimension ||
          blocks > limits.maxComputeWorkgroupsPerDimension
        )
          throw new RangeError('board exceeds dispatch limits')
        await initialize()
        if (!buffers || buffers.n !== n) await allocate(n, words, tileCount)
        const currentBuffers = buffers
        return await scoped(async () => {
          const last = (n - 1) & 31,
            tail = 0xffffffff >>> (31 - last)
          device.queue.writeBuffer(
            currentBuffers.uniform,
            0,
            new Uint32Array([n, stride, rule, tail, last, strips, blocks, 0])
          )
          device.queue.writeBuffer(currentBuffers.storage[0], 0, data)
          // Generation zero computes every tile, so the first flag plane starts full.
          device.queue.writeBuffer(currentBuffers.masks[0], 0, new Uint32Array(tileCount).fill(1))
          const encoder = device.createCommandEncoder()
          let current = 0
          // One pass, one dispatch per generation; board and flag planes ping-pong together.
          const pass = encoder.beginComputePass()
          pass.setPipeline(pipelines.main)
          for (let t = 0; t < steps; t++) {
            pass.setBindGroup(0, currentBuffers.bindGroups[current])
            pass.dispatchWorkgroups(strips, blocks)
            current = 1 - current
          }
          pass.end()
          encoder.copyBufferToBuffer(
            currentBuffers.storage[current],
            0,
            currentBuffers.readback,
            0,
            bytes
          )
          if (stats)
            encoder.copyBufferToBuffer(
              currentBuffers.masks[current],
              0,
              currentBuffers.readback,
              bytes,
              maskBytes
            )
          device.queue.submit([encoder.finish()])
          await currentBuffers.readback.mapAsync(mapRead)
          const result = new Uint32Array(words)
          let dirtyTilePercent = null
          try {
            result.set(new Uint32Array(currentBuffers.readback.getMappedRange(0, bytes)))
            if (stats) {
              const mask = new Uint32Array(currentBuffers.readback.getMappedRange(bytes, maskBytes))
              let dirty = 0
              for (let i = 0; i < tileCount; i++) if (mask[i] !== 0) dirty++
              dirtyTilePercent = (100 * dirty) / tileCount
            }
          } finally {
            currentBuffers.readback.unmap()
          }
          return { data: result, dirtyTilePercent }
        })
      }

      function randomBoard(n, seed) {
        const data = new Uint32Array(n * (n / 32))
        let state = seed
        for (let i = 0; i < data.length; i++)
          data[i] = state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return data
      }
      function gliderBoard(n) {
        const data = new Uint32Array(n * (n / 32)),
          stride = n / 32
        function set(x, y) {
          x = ((x % n) + n) % n
          y = ((y % n) + n) % n
          data[y * stride + (x >> 5)] |= 1 << (x & 31)
        }
        for (const [x, y] of [
          [0, 0],
          [127, n - 1],
          [n - 1, 127],
          [128, 128],
          [n - 2, n - 2]
        ])
          for (const [dx, dy] of [
            [1, 0],
            [2, 1],
            [0, 2],
            [1, 2],
            [2, 2]
          ])
            set(x + dx, y + dy)
        return data
      }
      const on = metaTile(document.getElementById('otcaData').textContent, 6152)
      const off = metaTile(document.getElementById('otcaOffData').textContent, 6152)
      function otcaBoard(side, checker) {
        const n = side * 2048,
          plane = new Uint32Array(n * (n / 32)),
          source = new Uint32Array(side)
        for (let y = 0; y < side; y++) {
          if (!checker) source[y] = (1 << side) - 1
          else for (let x = 0; x < side; x++) if ((x + y) & 1) source[y] |= 1 << x
        }
        placeTiles(plane, [off, on], source)
        return plane
      }
      function singleOTCA(n) {
        const side = n / 2048,
          plane = new Uint32Array(n * (n / 32))
        for (let y = 0; y < 2048; y++) plane.set(on.subarray(y * 64, y * 64 + 64), y * side * 64)
        return plane
      }
      function compare(expected, actual, label) {
        if (expected.length !== actual.length) throw Error(label + ': length mismatch')
        for (let i = 0; i < expected.length; i++)
          if (expected[i] !== actual[i])
            throw Error(label + ': mismatch at word ' + i + ': ' + expected[i] + ' != ' + actual[i])
      }
      function median(values) {
        return values.slice().sort((a, b) => a - b)[values.length >> 1]
      }
      async function time(callback) {
        const start = performance.now()
        await callback()
        return performance.now() - start
      }
      const round = (value, digits = 3) => Number(value.toFixed(digits))
      async function check(name, data, n, steps, rule = 6152) {
        const expected = await gpuRun(data, n, rule, steps)
        const actual = await maskRun(data, n, rule, steps, true)
        compare(expected, actual.data, name)
        return {
          name,
          n,
          steps,
          rule,
          exact: true,
          finalDirtyPercent: round(actual.dirtyTilePercent)
        }
      }
      const correctness = [
        await check('random-dense', randomBoard(128, 42), 128, 6),
        await check('highlife-random', randomBoard(256, 7), 256, 8, 6216),
        await check('seam-gliders', gliderBoard(256), 256, 24),
        await check('all-live-to-empty', new Uint32Array(128 * 4).fill(0xffffffff), 128, 20),
        await check('otca-on', otcaBoard(1, false), 2048, 8),
        await check('otca-on-long', otcaBoard(1, false), 2048, 64),
        await check('otca-checker', otcaBoard(2, true), 4096, 4)
      ]
      // Step counts are large enough that GPU compute dominates the fixed
      // per-call upload/readback overhead; the steps=1 rows expose that floor.
      const boards = [
        { name: 'otca-2048', n: 2048, data: otcaBoard(1, false), steps: [1, 64, 1024] },
        { name: 'otca-checker-8192', n: 8192, data: otcaBoard(4, true), steps: [1, 64, 512] },
        { name: 'single-otca-8192', n: 8192, data: singleOTCA(8192), steps: [64, 512, 1024] },
        { name: 'random-dense-2048', n: 2048, data: randomBoard(2048, 42), steps: [64, 1024] },
        { name: 'random-dense-8192', n: 8192, data: randomBoard(8192, 42), steps: [64, 512] },
        // Bounding case beyond the requested set: dies to empty after one
        // generation, so every flag clears and all later workgroups skip.
        {
          name: 'all-live-2048',
          n: 2048,
          data: new Uint32Array(2048 * 64).fill(0xffffffff),
          steps: [1024]
        }
      ]
      const samples = []
      for (const board of boards)
        for (const steps of board.steps) {
          const { name, n, data } = board,
            label = name + ' steps=' + steps
          const expected = await gpuRun(data, n, 6152, steps)
          const actual = await maskRun(data, n, 6152, steps, true)
          compare(expected, actual.data, label)
          const baselineTimes = [],
            maskTimes = []
          for (let i = 0; i < 7; i++) {
            if (i & 1) {
              maskTimes.push(await time(() => maskRun(data, n, 6152, steps, false)))
              baselineTimes.push(await time(() => gpuRun(data, n, 6152, steps)))
            } else {
              baselineTimes.push(await time(() => gpuRun(data, n, 6152, steps)))
              maskTimes.push(await time(() => maskRun(data, n, 6152, steps, false)))
            }
          }
          const baselineMs = median(baselineTimes),
            maskMs = median(maskTimes)
          samples.push({
            name,
            n,
            steps,
            exact: true,
            baselineMs: round(baselineMs),
            maskMs: round(maskMs),
            speedup: round(baselineMs / maskMs),
            finalDirtyPercent: round(actual.dirtyTilePercent),
            baselineGcellPerSecond: round((n * n * steps) / (baselineMs * 1e6)),
            maskEffectiveGcellPerSecond: round((n * n * steps) / (maskMs * 1e6))
          })
        }
      return {
        adapter: {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description
        },
        tile: { width: 128, height: 8, cells: 1024, halo: 1 },
        method:
          'one dispatch per generation, persistent double-buffered dirty flags, no readbacks during timing',
        correctness,
        samples
      }
    }, shader)
    console.log(JSON.stringify(results, null, 2))
  } finally {
    await browser.close()
  }
}
benchmark().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
