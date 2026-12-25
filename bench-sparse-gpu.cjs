// Experimental WebGPU dirty-tile benchmark. Includes upload, dispatch, statistics and readback.
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')
const { readFileSync } = require('node:fs')

async function benchmark() {
  const browser = await chromium.launch({
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan']
  })
  try {
    const page = await browser.newPage()
    await page.goto(pathToFileURL(__dirname + '/index.html').href)
    const shader = readFileSync(__dirname + '/bench-sparse-gpu.wgsl', 'utf8')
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
            prepare: device.createComputePipeline({
              layout: 'auto',
              compute: { module, entryPoint: 'prepare' }
            }),
            finalize: device.createComputePipeline({
              layout: 'auto',
              compute: { module, entryPoint: 'finalize' }
            }),
            main: device.createComputePipeline({
              layout: 'auto',
              compute: { module, entryPoint: 'main' }
            })
          }
        })
      }

      function destroyBuffers(old) {
        for (const buffer of [
          ...old.storage,
          ...old.masks,
          old.activeCount,
          old.indirect,
          old.activeTiles,
          old.readback,
          old.uniform
        ])
          buffer.destroy()
      }

      async function allocate(n, words, strips, blocks, tileCount, maskWords) {
        const previous = buffers
        const bytes = words * 4,
          maskBytes = maskWords * 4
        const created = await scoped(async () => {
          const storage = [0, 1].map(() =>
            device.createBuffer({
              size: bytes,
              usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
            })
          )
          const masks = [0, 1].map(() =>
            device.createBuffer({ size: maskBytes, usage: usage.STORAGE | usage.COPY_DST })
          )
          const activeCount = device.createBuffer({
            size: 4,
            usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
          })
          const indirect = device.createBuffer({
            size: 16,
            usage: usage.STORAGE | usage.INDIRECT | usage.COPY_DST
          })
          const activeTiles = device.createBuffer({
            size: tileCount * 4,
            usage: usage.STORAGE | usage.COPY_DST
          })
          // Four KiB leaves room for 1024 per-generation active counts after the board.
          const readback = device.createBuffer({
            size: bytes + 4096,
            usage: usage.MAP_READ | usage.COPY_DST
          })
          const uniform = device.createBuffer({ size: 32, usage: usage.UNIFORM | usage.COPY_DST })
          const prepareBindGroups = [0, 1].map((parity) =>
            device.createBindGroup({
              layout: pipelines.prepare.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: uniform } },
                { binding: 1, resource: { buffer: masks[parity] } },
                { binding: 2, resource: { buffer: masks[1 - parity] } },
                { binding: 3, resource: { buffer: activeCount } },
                { binding: 4, resource: { buffer: activeTiles } }
              ]
            })
          )
          const computeBindGroups = [0, 1].map((parity) =>
            device.createBindGroup({
              layout: pipelines.main.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: uniform } },
                { binding: 2, resource: { buffer: masks[1 - parity] } },
                { binding: 3, resource: { buffer: activeCount } },
                { binding: 4, resource: { buffer: activeTiles } },
                { binding: 5, resource: { buffer: storage[parity] } },
                { binding: 6, resource: { buffer: storage[1 - parity] } },
                { binding: 8, resource: { buffer: indirect } }
              ]
            })
          )
          const finalizeBindGroup = device.createBindGroup({
            layout: pipelines.finalize.getBindGroupLayout(0),
            entries: [
              { binding: 3, resource: { buffer: activeCount } },
              { binding: 7, resource: { buffer: indirect } }
            ]
          })
          return {
            n,
            words,
            storage,
            masks,
            activeCount,
            indirect,
            activeTiles,
            readback,
            uniform,
            prepareBindGroups,
            computeBindGroups,
            finalizeBindGroup
          }
        })
        buffers = created
        if (previous) destroyBuffers(previous)
      }

      async function sparseRun(data, n, rule, steps) {
        if (!(data instanceof Uint32Array)) throw new TypeError('data must be a Uint32Array')
        if (!Number.isSafeInteger(n) || n < 128 || n % 128)
          throw new RangeError('n must be a positive multiple of 128')
        const stride = n / 32,
          words = n * stride,
          strips = n / 128,
          blocks = n / 8
        const tileCount = strips * blocks,
          maskWords = Math.ceil(tileCount / 32),
          bytes = words * 4
        if (!Number.isSafeInteger(words) || data.length !== words)
          throw new RangeError('packed board size does not match n')
        if (!Number.isInteger(rule) || rule < 0 || rule > 0x3ffff)
          throw new RangeError('rule must be an 18-bit integer')
        if (!Number.isSafeInteger(steps) || steps < 0 || steps > 1024)
          throw new RangeError('steps must be between 0 and 1024')
        if (steps === 0) return { data: data.slice(), active: [] }
        const limits = device.limits
        if (
          bytes + 4096 > limits.maxBufferSize ||
          bytes > limits.maxStorageBufferBindingSize ||
          tileCount * 4 > limits.maxStorageBufferBindingSize
        )
          throw new RangeError('board exceeds WebGPU buffer limits')
        if (Math.ceil(maskWords / 64) > limits.maxComputeWorkgroupsPerDimension)
          throw new RangeError('board exceeds prepare dispatch limits')
        await initialize()
        if (!buffers || buffers.n !== n)
          await allocate(n, words, strips, blocks, tileCount, maskWords)
        const currentBuffers = buffers
        return await scoped(async () => {
          const full = new Uint32Array(maskWords).fill(0xffffffff)
          if (tileCount % 32) full[full.length - 1] = 0xffffffff >>> (32 - (tileCount % 32))
          device.queue.writeBuffer(
            currentBuffers.uniform,
            0,
            new Uint32Array([n, stride, rule, strips, blocks, tileCount, maskWords, 0])
          )
          device.queue.writeBuffer(currentBuffers.storage[0], 0, data)
          device.queue.writeBuffer(currentBuffers.masks[0], 0, full)
          const encoder = device.createCommandEncoder()
          // Clean tiles are skipped in both ping-pong planes, so start them equal.
          encoder.copyBufferToBuffer(
            currentBuffers.storage[0],
            0,
            currentBuffers.storage[1],
            0,
            bytes
          )
          let current = 0
          for (let t = 0; t < steps; t++) {
            encoder.clearBuffer(currentBuffers.activeCount, 0, 4)
            let pass = encoder.beginComputePass()
            pass.setPipeline(pipelines.prepare)
            pass.setBindGroup(0, currentBuffers.prepareBindGroups[current])
            pass.dispatchWorkgroups(Math.ceil(maskWords / 64))
            pass.end()
            pass = encoder.beginComputePass()
            pass.setPipeline(pipelines.finalize)
            pass.setBindGroup(0, currentBuffers.finalizeBindGroup)
            pass.dispatchWorkgroups(1)
            pass.end()
            encoder.copyBufferToBuffer(
              currentBuffers.activeCount,
              0,
              currentBuffers.readback,
              bytes + t * 4,
              4
            )
            pass = encoder.beginComputePass()
            pass.setPipeline(pipelines.main)
            pass.setBindGroup(0, currentBuffers.computeBindGroups[current])
            pass.dispatchWorkgroupsIndirect(currentBuffers.indirect, 0)
            pass.end()
            current = 1 - current
          }
          encoder.copyBufferToBuffer(
            currentBuffers.storage[current],
            0,
            currentBuffers.readback,
            0,
            bytes
          )
          device.queue.submit([encoder.finish()])
          await currentBuffers.readback.mapAsync(mapRead)
          const result = new Uint32Array(words),
            active = new Uint32Array(steps)
          try {
            result.set(new Uint32Array(currentBuffers.readback.getMappedRange(0, bytes)))
            active.set(new Uint32Array(currentBuffers.readback.getMappedRange(bytes, steps * 4)))
          } finally {
            currentBuffers.readback.unmap()
          }
          return { data: result, active: Array.from(active) }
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
      function activity(n, steps, active) {
        const tiles = (n / 128) * (n / 8),
          used = active.reduce((sum, count) => sum + count, 0)
        return {
          meanActivePercent: (100 * used) / (tiles * steps),
          finalActivePercent: (100 * active[active.length - 1]) / tiles,
          evaluatedCells: used * 1024
        }
      }
      async function check(name, data, n, steps) {
        const expected = await gpuRun(data, n, 6152, steps)
        const actual = await sparseRun(data, n, 6152, steps)
        compare(expected, actual.data, name)
        return { name, n, steps, exact: true, ...activity(n, steps, actual.active) }
      }
      const correctness = [
        await check('random-dense', randomBoard(128, 42), 128, 6),
        await check('seam-gliders', gliderBoard(256), 256, 24),
        await check('all-live-to-empty', new Uint32Array(128 * 4).fill(0xffffffff), 128, 20),
        await check('otca-on', otcaBoard(1, false), 2048, 8),
        await check('otca-checker', otcaBoard(2, true), 4096, 4)
      ]

      function median(values) {
        return values.slice().sort((a, b) => a - b)[values.length >> 1]
      }
      async function time(callback) {
        const start = performance.now()
        await callback()
        return performance.now() - start
      }
      const round = (value, digits = 3) => Number(value.toFixed(digits))
      const boards = [
        { name: 'otca-2048', n: 2048, data: otcaBoard(1, false), steps: [1, 8, 32] },
        { name: 'otca-checker-8192', n: 8192, data: otcaBoard(4, true), steps: [1, 8, 32] },
        { name: 'single-otca-8192', n: 8192, data: singleOTCA(8192), steps: [8, 32] },
        { name: 'random-dense-2048', n: 2048, data: randomBoard(2048, 42), steps: [8] }
      ]
      const samples = []
      for (const board of boards)
        for (const steps of board.steps) {
          const { name, n, data } = board,
            label = name + ' steps=' + steps
          const expected = await gpuRun(data, n, 6152, steps)
          const actual = await sparseRun(data, n, 6152, steps)
          compare(expected, actual.data, label)
          const baselineTimes = [],
            sparseTimes = []
          for (let i = 0; i < 7; i++) {
            if (i & 1) {
              sparseTimes.push(await time(() => sparseRun(data, n, 6152, steps)))
              baselineTimes.push(await time(() => gpuRun(data, n, 6152, steps)))
            } else {
              baselineTimes.push(await time(() => gpuRun(data, n, 6152, steps)))
              sparseTimes.push(await time(() => sparseRun(data, n, 6152, steps)))
            }
          }
          const baselineMs = median(baselineTimes),
            sparseMs = median(sparseTimes)
          samples.push({
            name,
            n,
            steps,
            exact: true,
            baselineMs: round(baselineMs),
            sparseMs: round(sparseMs),
            speedup: round(baselineMs / sparseMs),
            ...activity(n, steps, actual.active),
            baselineGcellPerSecond: round((n * n * steps) / (baselineMs * 1e6)),
            sparseEffectiveGcellPerSecond: round((n * n * steps) / (sparseMs * 1e6))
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
