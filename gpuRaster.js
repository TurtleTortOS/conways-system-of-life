// Standalone, serializable WebGPU board rasterizer for the large-board worker.
async function gpuRaster(device, buffer, period, n, view) {
  const execute = async () => {
    if (
      !Number.isInteger(n) ||
      n <= 0 ||
      !Number.isInteger(period) ||
      period <= 0 ||
      n % period !== 0
    )
      throw new RangeError('n and period must be positive and period must divide n')
    if (!device) throw new TypeError('device is required')
    const width = Math.floor(view.width)
    const height = Math.floor(view.height)
    if (!(width > 0) || !(height > 0))
      throw new RangeError('view width and height must be positive')
    const stride = Math.ceil(period / 32)
    const firstRow = view.firstRow || 0,
      lastRow = view.lastRow || period
    const startY = view.startY || 0,
      endPixel = view.endPixel || height
    const outputHeight = endPixel - startY
    if (
      !Number.isInteger(firstRow) ||
      !Number.isInteger(lastRow) ||
      !Number.isInteger(startY) ||
      !Number.isInteger(endPixel) ||
      firstRow < 0 ||
      lastRow < firstRow ||
      lastRow > period ||
      !(outputHeight > 0)
    ) {
      throw new RangeError('invalid packed-row viewport')
    }
    const rowCount = lastRow - firstRow
    const wordCount = rowCount * stride
    const byteCount = wordCount * 4
    if (!Number.isSafeInteger(wordCount) || wordCount <= 0)
      throw new RangeError('packed board is empty')
    const packed =
      buffer instanceof Uint32Array ||
      Object.prototype.toString.call(buffer) === '[object Uint32Array]'
        ? buffer
        : null
    if (packed) {
      if (packed.length < wordCount) throw new RangeError('buffer is too small')
    } else if (!buffer || (typeof buffer.size === 'number' && buffer.size < byteCount)) {
      throw new RangeError('buffer is too small')
    }

    const size = +view.size
    const x = +view.x,
      y = +view.y
    const scale = size / n
    const geometry = new Uint32Array(2 * (width + outputHeight))
    const colStart = geometry.subarray(0, width)
    const colEnd = geometry.subarray(width, 2 * width)
    const rowStart = geometry.subarray(2 * width, 2 * width + outputHeight)
    const rowEnd = geometry.subarray(2 * width + outputHeight)

    // Geometry is calculated with JavaScript numbers, as in rasterBoard. The
    // shader receives only integer source ranges and reads the packed words.
    if (
      size > 0 &&
      Number.isFinite(size) &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      scale > 0 &&
      Number.isFinite(scale)
    ) {
      if (scale > 1) {
        const c0 = Math.max(0, Math.floor(-x / scale))
        const c1 = Math.min(n, Math.ceil((width - x) / scale))
        const r0 = Math.max(firstRow, Math.floor(-y / scale))
        const r1 = Math.min(period === n ? lastRow : n, Math.ceil((height - y) / scale))
        for (let c = c0; c < c1; c++) {
          const px = Math.floor(x + c * scale)
          const endX = Math.min(width, Math.max(px + 1, Math.floor(x + (c + 1) * scale)))
          if (px >= width || endX <= 0) continue
          const lo = Math.max(0, px),
            hi = Math.min(width, endX)
          for (let p = lo; p < hi; p++) {
            if (!colEnd[p]) {
              colStart[p] = c
              colEnd[p] = c + 1
            } else {
              colStart[p] = Math.min(colStart[p], c)
              colEnd[p] = Math.max(colEnd[p], c + 1)
            }
          }
        }
        for (let r = r0; r < r1; r++) {
          const py = Math.max(0, Math.floor(y + r * scale))
          const endY = Math.min(height, Math.max(py + 1, Math.floor(y + (r + 1) * scale)))
          if (py >= height || endY <= 0) continue
          const lo = Math.max(startY, py),
            hi = Math.min(endPixel, endY)
          for (let p = lo; p < hi; p++) {
            const i = p - startY
            if (i < 0 || i >= outputHeight) continue
            if (!rowEnd[i]) {
              rowStart[i] = r
              rowEnd[i] = r + 1
            } else {
              rowStart[i] = Math.min(rowStart[i], r)
              rowEnd[i] = Math.max(rowEnd[i], r + 1)
            }
          }
        }
      } else {
        function invStart(coord, origin) {
          let c = Math.ceil((coord - origin) / scale)
          while (origin + (c - 1) * scale >= coord) c--
          while (origin + c * scale < coord) c++
          return c
        }
        const px0 = Math.max(0, Math.floor(x))
        const px1 = Math.min(width - 1, Math.floor(x + size))
        const py0 = Math.max(startY, Math.floor(y))
        const py1 = Math.min(endPixel - 1, Math.floor(y + size))
        if (px1 >= px0 && py1 >= py0) {
          for (let px = px0; px <= px1; px++) {
            let a = invStart(px, x),
              b = invStart(px + 1, x)
            if (a < 0) a = 0
            else if (a > n) a = n
            if (b < 0) b = 0
            else if (b > n) b = n
            if (b < a) b = a
            colStart[px] = a
            colEnd[px] = b
          }
          const visTop = Math.max(0, Math.floor(-y / scale))
          for (let py = py0; py <= py1; py++) {
            let a = invStart(py, y),
              b = invStart(py + 1, y)
            if (py === 0 && visTop < a) a = visTop
            if (a < 0) a = 0
            else if (a > n) a = n
            if (b < 0) b = 0
            else if (b > n) b = n
            if (b < a) b = a
            const i = py - startY
            rowStart[i] = Math.max(a, firstRow)
            rowEnd[i] = period === n ? Math.min(b, lastRow) : b
          }
        }
      }
    }

    const gpu = globalThis.navigator?.gpu
    const format =
      gpu && typeof gpu.getPreferredCanvasFormat === 'function'
        ? gpu.getPreferredCanvasFormat()
        : 'rgba8unorm'
    let cache = gpuRaster._cache
    if (cache && (cache.device !== device || cache.format !== format)) {
      for (const key of ['uniform', 'geometry']) {
        if (cache[key] && typeof cache[key].destroy === 'function') cache[key].destroy()
      }
      if (cache.inputOwned && cache.input && typeof cache.input.destroy === 'function')
        cache.input.destroy()
      cache = null
    }
    if (!cache) {
      cache = gpuRaster._cache = {
        device,
        format,
        pipeline: null,
        uniform: null,
        geometry: null,
        geometryBytes: 0,
        canvas: null,
        context: null,
        configured: false,
        input: null,
        inputOwned: false,
        inputCapacity: 0,
        bindGroup: null,
        bindSource: null,
        bindBytes: 0
      }
    }
    const usage =
      typeof GPUBufferUsage === 'undefined'
        ? { COPY_DST: 8, STORAGE: 32, UNIFORM: 64 }
        : GPUBufferUsage
    const limits = device.limits || {}
    const maxTexture =
      typeof limits.maxTextureDimension2D === 'number' ? limits.maxTextureDimension2D : Infinity
    const maxBuffer = typeof limits.maxBufferSize === 'number' ? limits.maxBufferSize : Infinity
    const maxStorage =
      typeof limits.maxStorageBufferBindingSize === 'number'
        ? limits.maxStorageBufferBindingSize
        : maxBuffer
    if (width > maxTexture || outputHeight > maxTexture)
      throw new RangeError('viewport exceeds WebGPU texture limits')
    if (
      byteCount > maxBuffer ||
      byteCount > maxStorage ||
      geometry.byteLength > maxBuffer ||
      geometry.byteLength > maxStorage
    )
      throw new RangeError('raster resources exceed WebGPU buffer limits')

    async function scoped(callback) {
      if (typeof device.pushErrorScope !== 'function' || typeof device.popErrorScope !== 'function')
        return callback()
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

    return scoped(async () => {
      if (!cache.pipeline) {
        const shader = `
struct Params {
  board: vec4<u32>,
  viewport: vec4<u32>,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> words: array<u32>;
@group(0) @binding(2) var<storage, read> geometry: array<u32>;

fn readWord(row: u32, wi: u32) -> u32 {
  let tileRow = row % params.board.y;
  let localRow = i32(tileRow) - i32(params.board.w);
  if (localRow < 0 || localRow >= i32(params.viewport.x) - i32(params.board.w)) {
    return 0u;
  }
  return words[u32(localRow) * params.board.z + wi];
}

fn segmentHas(row: u32, x0: u32, len: u32) -> bool {
  var wi = x0 >> 5u;
  var bit = x0 & 31u;
  var left = len;
  loop {
    if (left == 0u) { break; }
    let take = min(32u - bit, left);
    let mask = (0xffffffffu >> (32u - take)) << bit;
    if ((readWord(row, wi) & mask) != 0u) { return true; }
    left = left - take;
    wi = wi + 1u;
    bit = 0u;
  }
  return false;
}

fn rowHasRange(row: u32, cs: u32, ce: u32) -> bool {
  let length = ce - cs;
  if (length == 0u) { return false; }
  let count = min(length, params.board.y);
  let x0 = cs % params.board.y;
  let first = min(count, params.board.y - x0);
  if (segmentHas(row, x0, first)) { return true; }
  if (first < count && segmentHas(row, 0u, count - first)) { return true; }
  return false;
}

fn anyRectangle(cs: u32, ce: u32, rs: u32, re: u32) -> bool {
  if (ce <= cs || re <= rs) { return false; }
  let count = min(re - rs, params.board.y);
  for (var k = 0u; k < count; k = k + 1u) {
    if (rowHasRange(rs + k, cs, ce)) { return true; }
  }
  return false;
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  var points = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(points[index], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let px = u32(position.x);
  let py = u32(position.y);
  let width = params.viewport.y;
  let height = params.viewport.z;
  let cs = geometry[px];
  let ce = geometry[width + px];
  let rs = geometry[2u * width + py];
  let re = geometry[2u * width + height + py];
  var color = vec4<f32>(8.0 / 255.0, 19.0 / 255.0, 16.0 / 255.0, 1.0);
  if (anyRectangle(cs, ce, rs, re)) {
    color = vec4<f32>(185.0 / 255.0, 248.0 / 255.0, 121.0 / 255.0, 1.0);
  }
  return color;
}`
        const shaderModule = device.createShaderModule({ code: shader })
        if (typeof shaderModule.getCompilationInfo === 'function') {
          const info = await shaderModule.getCompilationInfo()
          const error = info.messages.find((message) => message.type === 'error')
          if (error)
            throw new Error('WGSL ' + error.lineNum + ':' + error.linePos + ' · ' + error.message)
        }
        cache.pipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: shaderModule, entryPoint: 'vs' },
          fragment: { module: shaderModule, entryPoint: 'fs', targets: [{ format }] },
          primitive: { topology: 'triangle-list' }
        })
      }
      if (!cache.uniform)
        cache.uniform = device.createBuffer({
          size: 32,
          usage: usage.UNIFORM | usage.COPY_DST
        })
      if (!cache.canvas) {
        cache.canvas = new globalThis.OffscreenCanvas(width, outputHeight)
        cache.context = cache.canvas.getContext('webgpu')
        if (!cache.context) throw new Error('OffscreenCanvas WebGPU context is unavailable')
      } else if (cache.canvas.width !== width || cache.canvas.height !== outputHeight) {
        cache.canvas.width = width
        cache.canvas.height = outputHeight
        cache.configured = false
      }
      if (!cache.configured) {
        cache.context.configure({ device, format, alphaMode: 'opaque' })
        cache.configured = true
      }

      let source = buffer
      if (packed) {
        if (!cache.input || cache.inputCapacity < byteCount) {
          if (cache.input && typeof cache.input.destroy === 'function') cache.input.destroy()
          cache.input = device.createBuffer({
            size: byteCount,
            usage: usage.STORAGE | usage.COPY_DST
          })
          cache.inputCapacity = byteCount
          cache.inputOwned = true
          cache.bindGroup = null
        }
        device.queue.writeBuffer(cache.input, 0, packed.subarray(0, wordCount))
        source = cache.input
      }
      if (!cache.geometry || cache.geometryBytes !== geometry.byteLength) {
        if (cache.geometry && typeof cache.geometry.destroy === 'function') cache.geometry.destroy()
        cache.geometry = device.createBuffer({
          size: geometry.byteLength,
          usage: usage.STORAGE | usage.COPY_DST
        })
        cache.geometryBytes = geometry.byteLength
        cache.bindGroup = null
      }
      device.queue.writeBuffer(
        cache.uniform,
        0,
        new Uint32Array([n, period, stride, firstRow, lastRow, width, outputHeight, 0])
      )
      device.queue.writeBuffer(cache.geometry, 0, geometry)
      if (!cache.bindGroup || cache.bindSource !== source || cache.bindBytes !== byteCount) {
        cache.bindGroup = device.createBindGroup({
          layout: cache.pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: cache.uniform } },
            { binding: 1, resource: { buffer: source, offset: 0, size: byteCount } },
            {
              binding: 2,
              resource: { buffer: cache.geometry, offset: 0, size: geometry.byteLength }
            }
          ]
        })
        cache.bindSource = source
        cache.bindBytes = byteCount
      }

      const encoder = device.createCommandEncoder()
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: cache.context.getCurrentTexture().createView(),
            clearValue: { r: 8 / 255, g: 19 / 255, b: 16 / 255, a: 1 },
            loadOp: 'clear',
            storeOp: 'store'
          }
        ]
      })
      pass.setPipeline(cache.pipeline)
      pass.setBindGroup(0, cache.bindGroup)
      pass.draw(3)
      pass.end()
      device.queue.submit([encoder.finish()])
      if (typeof device.queue.onSubmittedWorkDone === 'function')
        await device.queue.onSubmittedWorkDone()
      // Floorp drops the canvas configuration when transferring a frame.
      cache.configured = false
      return cache.canvas.transferToImageBitmap()
    })
  }

  // A worker reuses this function object, so serialize access to its canvas and buffers.
  const result = (gpuRaster._queue || Promise.resolve()).then(execute)
  gpuRaster._queue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

if (typeof module !== 'undefined' && module.exports) module.exports = gpuRaster
