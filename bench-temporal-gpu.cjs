// Standalone packed B3/S23 WebGPU temporal-blocking prototype.
// Run: node bench-temporal-gpu.cjs [--quick] [--software]
// Boards must be 128-cell aligned. Timings include upload, dispatch and readback.
const { chromium } = require('playwright')
const { pathToFileURL } = require('node:url')

const COMMON_SHADER = `
struct Params {
  n: u32,
  stride: u32,
  steps: u32,
  pad: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<u32>;
@group(0) @binding(2) var<storage, read_write> destination: array<u32>;

struct Triple {
  mid: u32,
  low: u32,
  high: u32,
  sides: u32,
  pair: u32,
};
fn majority(a: u32, b: u32, c: u32) -> u32 {
  return (a&b)|((a^b)&c);
}
fn makeTriple(mid: u32, left: u32, right: u32) -> Triple {
  let sides=left^right;
  return Triple(mid,sides^mid,(left&right)|(sides&mid),sides,left&right);
}
// The same bit-sliced B3/S23 reduction as sweep.c's dense Triple kernel.
fn lifeTriple(a: Triple, b: Triple, c: Triple) -> u32 {
  let s=majority(a.low,b.sides,c.low);
  let ones=a.low^b.sides^c.low;
  let two=a.high^b.pair^c.high;
  let high=majority(a.high,b.pair,c.high);
  return (ones|b.mid)&(two^s)&~(high|(two&s));
}
`

const BASELINE_SHADER =
  COMMON_SHADER +
  `
fn globalWord(row: u32, col: u32) -> u32 {
  return source[row*params.stride+col];
}
fn globalTriple(row: u32, col: u32) -> Triple {
  let mid=globalWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let left=(mid<<1u)|(globalWord(row,previousCol)>>31u);
  let right=(mid>>1u)|(globalWord(row,nextCol)<<31u);
  return makeTriple(mid,left,right);
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let x=id.x;
  let y=id.y;
  if (x>=params.stride || y>=params.n) { return; }
  let above=select(y-1u,params.n-1u,y==0u);
  let below=select(y+1u,0u,y+1u==params.n);
  destination[y*params.stride+x]=lifeTriple(
    globalTriple(above,x),globalTriple(y,x),globalTriple(below,x));
}
`

const TEMPORAL_SHADER =
  COMMON_SHADER +
  `
// A row covers 192 bits: one left halo word, four interior words, one right
// halo word. Only the bits inside the current temporal radius are meaningful.
struct Row { words: array<u32,6> };
var<workgroup> tile: array<u32,576>; // two planes of 48 rows * 6 words

fn wrap(value: i32, size: u32) -> u32 {
  let s=i32(size);
  return u32((value%s+s)%s);
}
fn wordMask(word: u32, radius: u32) -> u32 {
  if (word==0u) {
    if (radius==0u) { return 0u; }
    return 0xffffffffu<<(32u-radius);
  }
  if (word==5u) {
    if (radius==0u) { return 0u; }
    return (1u<<radius)-1u;
  }
  return 0xffffffffu;
}
fn sharedRow(offset: u32, row: u32) -> Row {
  var result: Row;
  for (var j=0u;j<6u;j++) {
    result.words[j]=tile[offset+row*6u+j];
  }
  return result;
}
fn westRow(row: Row, word: u32) -> u32 {
  var result=row.words[word]<<1u;
  if (word>0u) { result=result|(row.words[word-1u]>>31u); }
  return result;
}
fn eastRow(row: Row, word: u32) -> u32 {
  var result=row.words[word]>>1u;
  if (word<5u) { result=result|(row.words[word+1u]<<31u); }
  return result;
}
fn rowTriple(row: Row, word: u32) -> Triple {
  return makeTriple(row.words[word],westRow(row,word),eastRow(row,word));
}
@compute @workgroup_size(256)
fn main(
  @builtin(workgroup_id) group: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>
) {
  let activeRows=32u+2u*params.steps;
  // Load the complete initial halo, wrapping both torus seams. The outer
  // shared words are deliberately not wrapped: their invalid bits are masked.
  for (var i=local.x;i<activeRows*6u;i+=256u) {
    let row=i/6u;
    let word=i%6u;
    let gx=wrap(i32(group.x*4u+word)-1,params.stride);
    let gy=wrap(i32(group.y*32u+row)-i32(params.steps),params.n);
    tile[i]=source[gy*params.stride+gx]&wordMask(word,params.steps);
  }
  workgroupBarrier();

  // Each generation shrinks the valid rectangle by one cell on every side.
  // The opposite plane is written, so no invocation reads a racy update.
  for (var t=0u;t<params.steps;t++) {
    let sourceOffset=(t&1u)*288u;
    let destinationOffset=(1u-(t&1u))*288u;
    let radius=params.steps-t-1u;
    for (var i=local.x;i<activeRows*6u;i+=256u) {
      let row=i/6u;
      let word=i%6u;
      var result=0u;
      if (row>t && row<activeRows-t-1u) {
        let a=sharedRow(sourceOffset,row-1u);
        let b=sharedRow(sourceOffset,row);
        let c=sharedRow(sourceOffset,row+1u);
        result=lifeTriple(rowTriple(a,word),rowTriple(b,word),rowTriple(c,word))&
          wordMask(word,radius);
      }
      tile[destinationOffset+i]=result;
    }
    workgroupBarrier();
  }

  // Only the 128x32 interior is written back; all intermediate generations
  // remain in workgroup storage.
  let finalOffset=(params.steps&1u)*288u;
  for (var i=local.x;i<128u;i+=256u) {
    let y=i/4u;
    let word=i%4u+1u;
    let row=params.steps+y;
    let gx=group.x*4u+i%4u;
    let gy=group.y*32u+y;
    destination[gy*params.stride+gx]=tile[finalOffset+row*6u+word];
  }
}
`

async function main() {
  const quick = process.argv.includes('--quick')
  const software = process.argv.includes('--software')
  const args = ['--enable-unsafe-webgpu']
  if (software) args.push('--use-angle=swiftshader')
  else args.push('--enable-features=Vulkan', '--use-angle=vulkan')
  const browser = await chromium.launch({ headless: true, args })
  try {
    const page = await browser.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    // A file URL is a secure context and makes this file the only input.
    await page.goto(pathToFileURL(__filename).href)
    const report = await page.evaluate(
      async ({ baselineShader, temporalShader, quick, software }) => {
        const gpu = navigator.gpu
        if (!gpu) throw Error('navigator.gpu is unavailable; use a WebGPU-enabled Chromium')
        const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' })
        if (!adapter) throw Error('No WebGPU adapter; try --software for SwiftShader')
        const device = await adapter.requestDevice()
        const usage =
          typeof GPUBufferUsage === 'undefined'
            ? { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, STORAGE: 32, UNIFORM: 64 }
            : GPUBufferUsage
        const mapRead = typeof GPUMapMode === 'undefined' ? 1 : GPUMapMode.READ
        const computeStage = typeof GPUShaderStage === 'undefined' ? 4 : GPUShaderStage.COMPUTE
        const storageLimit =
          device.limits.maxComputeWorkgroupStorageSize ||
          device.limits.maxWorkgroupStorageSize ||
          16384
        if (storageLimit < 2304)
          throw Error('Need 2304 bytes of workgroup storage, got ' + storageLimit)
        if ((device.limits.maxComputeInvocationsPerWorkgroup || 256) < 256)
          throw Error('Need 256 compute invocations per workgroup')

        async function checked(callback) {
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
          if (gpuError) throw Error(gpuError.message)
          return value
        }
        const bindGroupLayout = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: computeStage, buffer: { type: 'uniform' } },
            { binding: 1, visibility: computeStage, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: computeStage, buffer: { type: 'storage' } }
          ]
        })
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] })
        async function makePipeline(code) {
          const module = device.createShaderModule({ code })
          if (module.getCompilationInfo) {
            const info = await module.getCompilationInfo()
            const errors = info.messages.filter((message) => message.type === 'error')
            if (errors.length)
              throw Error(
                errors
                  .map(
                    (message) =>
                      'WGSL ' + message.lineNum + ':' + message.linePos + ' ' + message.message
                  )
                  .join('\n')
              )
          }
          return device.createComputePipeline({
            layout: pipelineLayout,
            compute: { module, entryPoint: 'main' }
          })
        }
        const [baselinePipeline, temporalPipeline] = await checked(async () => [
          await makePipeline(baselineShader),
          await makePipeline(temporalShader)
        ])

        const runners = new Map()
        function getRunner(n) {
          if (runners.has(n)) return runners.get(n)
          if (!Number.isSafeInteger(n) || n <= 0 || n % 128 !== 0)
            throw RangeError('Temporal prototype requires a positive n divisible by 128')
          const stride = n / 32,
            words = n * stride,
            bytes = words * 4
          const maxBuffer = device.limits.maxBufferSize || Infinity
          const maxStorage = device.limits.maxStorageBufferBindingSize || maxBuffer
          if (bytes > maxBuffer || bytes > maxStorage)
            throw RangeError('Board exceeds WebGPU buffer limits')
          const storage = [0, 1].map(() =>
            device.createBuffer({
              size: bytes,
              usage: usage.STORAGE | usage.COPY_SRC | usage.COPY_DST
            })
          )
          const readback = device.createBuffer({
            size: bytes,
            usage: usage.MAP_READ | usage.COPY_DST
          })
          // Each temporal chunk needs its own uniform: writes to one uniform
          // before a single submit would otherwise all observe the last chunk.
          const uniforms = Array.from({ length: 8 }, () =>
            device.createBuffer({ size: 16, usage: usage.UNIFORM | usage.COPY_DST })
          )
          const bindGroups = uniforms.map((uniform) =>
            [0, 1].map((parity) =>
              device.createBindGroup({
                layout: bindGroupLayout,
                entries: [
                  { binding: 0, resource: { buffer: uniform } },
                  { binding: 1, resource: { buffer: storage[parity] } },
                  { binding: 2, resource: { buffer: storage[1 - parity] } }
                ]
              })
            )
          )
          const runner = { n, stride, words, bytes, storage, readback, uniforms, bindGroups }
          runners.set(n, runner)
          return runner
        }

        async function execute(runner, data, steps, temporal) {
          if (!(data instanceof Uint32Array) || data.length !== runner.words)
            throw RangeError('Packed board size does not match n')
          if (!Number.isSafeInteger(steps) || steps < 0 || steps > 64)
            throw RangeError('Steps must be an integer from 0 through 64')
          if (steps === 0) return data.slice()
          const chunks = temporal ? Math.ceil(steps / 8) : steps
          if (temporal && chunks > 8)
            throw RangeError('Temporal prototype accepts at most 64 steps')
          return checked(async () => {
            if (temporal) {
              for (let part = 0; part < chunks; part++) {
                const count = Math.min(8, steps - part * 8)
                device.queue.writeBuffer(
                  runner.uniforms[part],
                  0,
                  new Uint32Array([runner.n, runner.stride, count, 0])
                )
              }
            } else
              device.queue.writeBuffer(
                runner.uniforms[0],
                0,
                new Uint32Array([runner.n, runner.stride, 0, 0])
              )
            device.queue.writeBuffer(runner.storage[0], 0, data)
            const encoder = device.createCommandEncoder()
            let current = 0
            for (let part = 0; part < chunks; part++) {
              const pass = encoder.beginComputePass()
              pass.setPipeline(temporal ? temporalPipeline : baselinePipeline)
              pass.setBindGroup(0, runner.bindGroups[temporal ? part : 0][current])
              if (temporal) pass.dispatchWorkgroups(runner.n / 128, runner.n / 32)
              else pass.dispatchWorkgroups(Math.ceil(runner.stride / 8), Math.ceil(runner.n / 8))
              pass.end()
              current = 1 - current
            }
            encoder.copyBufferToBuffer(runner.storage[current], 0, runner.readback, 0, runner.bytes)
            device.queue.submit([encoder.finish()])
            await runner.readback.mapAsync(mapRead)
            const result = new Uint32Array(runner.words)
            try {
              result.set(new Uint32Array(runner.readback.getMappedRange()))
            } finally {
              runner.readback.unmap()
            }
            return result
          })
        }

        // Independent cell-by-cell toroidal oracle; intentionally does not use
        // the bit-sliced shader reduction as its reference.
        function referenceStep(src, n) {
          const stride = n / 32,
            out = new Uint32Array(src.length)
          const cell = (y, x) => (src[y * stride + (x >> 5)] >>> (x & 31)) & 1
          for (let y = 0; y < n; y++) {
            const ym = (y + n - 1) % n,
              yp = (y + 1) % n
            for (let x = 0; x < n; x++) {
              const xm = (x + n - 1) % n,
                xp = (x + 1) % n
              const count =
                cell(ym, xm) +
                cell(ym, x) +
                cell(ym, xp) +
                cell(y, xm) +
                cell(y, xp) +
                cell(yp, xm) +
                cell(yp, x) +
                cell(yp, xp)
              if (count === 3 || (count === 2 && cell(y, x)))
                out[y * stride + (x >> 5)] |= (1 << (x & 31)) >>> 0
            }
          }
          return out
        }
        function reference(src, n, steps) {
          let current = src.slice()
          for (let t = 0; t < steps; t++) current = referenceStep(current, n)
          return current
        }
        function compare(actual, expected, label) {
          if (actual.length !== expected.length) throw Error(label + ' length mismatch')
          for (let i = 0; i < actual.length; i++)
            if (actual[i] !== expected[i])
              throw Error(label + ' word ' + i + ': got ' + actual[i] + ' expected ' + expected[i])
        }
        function dense(n, seed) {
          let state = seed >>> 0
          const data = new Uint32Array(n * (n / 32))
          for (let i = 0; i < data.length; i++)
            data[i] = state = (Math.imul(state, 1664525) + 1013904223) >>> 0
          return data
        }
        function put(data, n, x, y) {
          x = (x + n) % n
          y = (y + n) % n
          data[y * (n / 32) + (x >> 5)] |= (1 << (x & 31)) >>> 0
        }
        function glider(data, n, x, y) {
          for (const [dx, dy] of [
            [1, 0],
            [2, 1],
            [0, 2],
            [1, 2],
            [2, 2]
          ])
            put(data, n, x + dx, y + dy)
        }

        let parityCases = 0
        const paritySizes = quick ? [128, 256] : [128, 256, 384]
        const paritySteps = quick ? [1, 3, 8, 11, 64] : [1, 2, 3, 4, 8, 11, 64]
        for (const n of paritySizes) {
          const runner = getRunner(n),
            data = dense(n, 0x42 + n)
          for (const steps of paritySteps) {
            const expected = reference(data, n, steps)
            compare(
              await execute(runner, data, steps, false),
              expected,
              `baseline n=${n} steps=${steps}`
            )
            compare(
              await execute(runner, data, steps, true),
              expected,
              `temporal n=${n} steps=${steps}`
            )
            parityCases += 2
          }
        }
        // Directed gliders cross both workgroup tile seams and the torus seam.
        {
          const n = 128,
            runner = getRunner(n),
            data = new Uint32Array(n * (n / 32))
          for (const [x, y] of [
            [0, 0],
            [126, 30],
            [127, 31],
            [n - 2, n - 2]
          ])
            glider(data, n, x, y)
          for (const steps of [1, 8, 11]) {
            const expected = reference(data, n, steps)
            compare(
              await execute(runner, data, steps, false),
              expected,
              `directed baseline steps=${steps}`
            )
            compare(
              await execute(runner, data, steps, true),
              expected,
              `directed temporal steps=${steps}`
            )
            parityCases += 2
          }
        }
        for (const [name, data] of [
          ['empty', new Uint32Array(128 * 4)],
          ['all-live', new Uint32Array(128 * 4).fill(0xffffffff)]
        ]) {
          const runner = getRunner(128),
            expected = reference(data, 128, 8)
          compare(await execute(runner, data, 8, false), expected, name + ' baseline')
          compare(await execute(runner, data, 8, true), expected, name + ' temporal')
          parityCases += 2
        }

        async function measure(runner, data, steps, temporal, runs) {
          await execute(runner, data, steps, temporal) // warm up pipelines and buffers
          const samples = []
          for (let i = 0; i < runs; i++) {
            const start = performance.now()
            await execute(runner, data, steps, temporal)
            samples.push(performance.now() - start)
          }
          samples.sort((a, b) => a - b)
          const medianMs = samples[samples.length >> 1]
          return {
            medianMs,
            minMs: samples[0],
            gcellPerSecond: (runner.n * runner.n * steps) / (medianMs * 1e6)
          }
        }

        const sizes = quick ? [256, 512] : [1024, 2048, 4096]
        const stepList = quick ? [1, 8] : [1, 8, 32, 64]
        const runs = quick ? 3 : 5
        const benchmarks = []
        let denseParityCases = 0
        for (const n of sizes) {
          const runner = getRunner(n),
            data = dense(n, 0x9000 + n)
          for (const steps of stepList) {
            const expected = await execute(runner, data, steps, false)
            const actual = await execute(runner, data, steps, true)
            compare(actual, expected, `dense parity n=${n} steps=${steps}`)
            denseParityCases++
            const baseline = await measure(runner, data, steps, false, runs)
            const temporal = await measure(runner, data, steps, true, runs)
            benchmarks.push({
              n,
              steps,
              baseline,
              temporal,
              speedup: baseline.medianMs / temporal.medianMs
            })
          }
        }
        const info = adapter.info || {}
        const description = [info.vendor, info.architecture, info.description]
          .filter(Boolean)
          .join(' ')
        const isSoftware =
          software ||
          adapter.isFallbackAdapter === true ||
          /swiftshader|llvmpipe|software/i.test(description)
        const wins = benchmarks.filter((result) => result.speedup > 1).length
        const recommendations = [
          wins
            ? `Temporal blocking led in ${wins}/${benchmarks.length} configurations; tune tile height and chunk length on hardware.`
            : 'No temporal speedup appeared; reduce redundant halo computation or increase tile dimensions before integrating.',
          'Add masked tail words and partial-tile coverage before relaxing the n % 128 restriction.',
          'Use GPU timestamps for dispatch-only comparisons; these timings include upload and readback.'
        ]
        if (isSoftware)
          recommendations.unshift(
            'Software adapter detected: use these numbers for correctness, not hardware selection.'
          )
        return {
          adapter: {
            vendor: info.vendor || 'unknown',
            architecture: info.architecture || 'unknown',
            description: info.description || 'unknown',
            software: isSoftware
          },
          workgroup: { tile: '128x32', threads: 256, sharedBytes: 2304, maxStepsPerDispatch: 8 },
          parity: {
            cpuOracleComparisons: parityCases,
            denseGpuCases: denseParityCases,
            status: 'passed'
          },
          benchmarks,
          recommendations
        }
      },
      { baselineShader: BASELINE_SHADER, temporalShader: TEMPORAL_SHADER, quick, software }
    )
    if (pageErrors.length) throw Error(pageErrors.join('\n'))
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error.stack || error)
  process.exitCode = 1
})
