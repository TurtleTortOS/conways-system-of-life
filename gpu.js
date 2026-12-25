async function gpuRun(data, n, rule, steps, render) {
  if (data !== null && !(data instanceof Uint32Array))
    throw new TypeError('data must be a Uint32Array')
  if (!Number.isSafeInteger(n) || n <= 0 || n > 0xffffffff)
    throw new RangeError('invalid board width')
  const stride = Math.ceil(n / 32),
    words = n * stride
  if (
    !Number.isSafeInteger(words) ||
    words > 0xffffffff ||
    (data !== null && data.length !== words)
  )
    throw new RangeError('packed board size does not match n')
  if (!Number.isInteger(rule) || rule < 0 || rule > 0x3ffff)
    throw new RangeError('rule must be an 18-bit integer')
  if (!Number.isSafeInteger(steps) || steps < 0)
    throw new RangeError('steps must be a non-negative integer')
  if (render != null && typeof render !== 'function')
    throw new TypeError('render must be a function')
  const hasRender = typeof render === 'function'
  if (gpuRun._error) throw gpuRun._error
  if (steps === 0 && data !== null && !hasRender) return data.slice()

  const execute = async () => {
    if (gpuRun._error) throw gpuRun._error
    if (data === null && (!gpuRun.buffers || gpuRun.buffers.words !== words))
      throw new RangeError('data=null requires a cached board of the same size')
    if (!gpuRun.device) {
      const gpu = globalThis.navigator?.gpu
      if (!gpu) throw new Error('navigator.gpu is undefined in this execution context')
      const adapter = await gpu.requestAdapter()
      if (!adapter)
        throw new Error(
          'navigator.gpu.requestAdapter() returned null. The browser provided no compatible adapter.'
        )
      const device = await adapter.requestDevice()
      if (!device) throw new Error('adapter.requestDevice() returned no device')
      gpuRun.device = device
      gpuRun.pipeline = null
      gpuRun.buffers = null
      gpuRun._error = null
      if (device.lost && typeof device.lost.then === 'function') {
        let rejectLoss
        const loss = new Promise((_, reject) => {
          rejectLoss = reject
        })
        gpuRun._loss = loss
        // A device can be lost while no call is awaiting the race below.
        loss.catch(() => {})
        device.lost.then((info) => {
          const detail = info?.message ? ': ' + info.message : ''
          const error = new Error('WebGPU device lost' + detail)
          gpuRun._error = error
          rejectLoss(error)
        })
      } else gpuRun._loss = null
    }
    const device = gpuRun.device
    if (gpuRun._error) throw gpuRun._error

    const bytes = words * 4,
      limits = device.limits || {}
    const maxBuffer = typeof limits.maxBufferSize === 'number' ? limits.maxBufferSize : Infinity
    const maxStorage =
      typeof limits.maxStorageBufferBindingSize === 'number'
        ? limits.maxStorageBufferBindingSize
        : maxBuffer
    const maxDispatch =
      typeof limits.maxComputeWorkgroupsPerDimension === 'number'
        ? limits.maxComputeWorkgroupsPerDimension
        : 65535
    const dispatchX = Math.ceil(stride / 8),
      dispatchY = Math.ceil(n / 8)
    if (bytes > maxBuffer || bytes > maxStorage)
      throw new RangeError('board exceeds WebGPU buffer limits')
    if (dispatchX > maxDispatch || dispatchY > maxDispatch)
      throw new RangeError('board exceeds WebGPU dispatch limits')

    const usage =
      typeof GPUBufferUsage === 'undefined'
        ? { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, STORAGE: 32, UNIFORM: 64 }
        : GPUBufferUsage
    const mapRead = typeof GPUMapMode === 'undefined' ? 1 : GPUMapMode.READ
    const last = (n - 1) & 31,
      tail = 0xffffffff >>> (31 - last)
    const shader = `
struct Params {
  n: u32,
  stride: u32,
  rule: u32,
  words: u32,
  tail: u32,
  last: u32,
  pad0: u32,
  pad1: u32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> source: array<u32>;
@group(0) @binding(2) var<storage, read_write> destination: array<u32>;

fn readWord(row: u32, col: u32) -> u32 {
  let value=source[row*params.stride+col];
  if (col+1u==params.stride) { return value&params.tail; }
  return value;
}
fn west(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let previous=readWord(row,previousCol);
  let wrapped=select(previous>>31u,previous>>params.last,col==0u);
  return (current<<1u)|wrapped;
}
fn east(row: u32, col: u32) -> u32 {
  let current=readWord(row,col);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let next=readWord(row,nextCol);
  let wrapped=select(next<<31u,(next&1u)<<params.last,col+1u==params.stride);
  return (current>>1u)|wrapped;
}
fn accumulate(value: u32, state: vec4<u32>) -> vec4<u32> {
  let two=state.x&value;
  let four=state.y&two;
  let eight=state.z&four;
  return vec4<u32>(state.x^value,state.y^two,state.z^four,state.w|eight);
}

fn packedMajority(a: u32, b: u32, c: u32) -> u32 {
  return (a&b)|((a^b)&c);
}
// Return the left, center and right packed words for one row. readWord keeps
// unused tail bits out of the torus, including at the horizontal seam.
fn packedHorizontal(row: u32, col: u32) -> vec3<u32> {
  let middle=readWord(row,col);
  let previousCol=select(col-1u,params.stride-1u,col==0u);
  let nextCol=select(col+1u,0u,col+1u==params.stride);
  let previous=readWord(row,previousCol);
  let next=readWord(row,nextCol);
  let left=(middle<<1u)|select(previous>>31u,previous>>params.last,col==0u);
  let right=(middle>>1u)|select(next<<31u,(next&1u)<<params.last,col+1u==params.stride);
  return vec3<u32>(left,middle,right);
}
// Bit-sliced B3/S23 from sweep.c's compactResult: retain each row's side
// planes, then reconstruct the count planes without a nine-count loop.
fn packedLife(a: vec3<u32>, b: vec3<u32>, c: vec3<u32>) -> u32 {
  let aSides=a.x^a.z;
  let aPair=a.x&a.z;
  let aLow=aSides^a.y;
  let aHigh=aPair|(aSides&a.y);
  let cSides=c.x^c.z;
  let cPair=c.x&c.z;
  let cLow=cSides^c.y;
  let cHigh=cPair|(cSides&c.y);
  let bSides=b.x^b.z;
  let bPair=b.x&b.z;
  let s=packedMajority(aLow,bSides,cLow);
  let ones=aLow^bSides^cLow;
  let two=aHigh^bPair^cHigh;
  let high=packedMajority(aHigh,bPair,cHigh);
  return (ones|b.y)&(two^s)&~(high|(two&s));
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let x=id.x;
  let y=id.y;
  if (x>=params.stride || y>=params.n) { return; }
  let index=y*params.stride+x;
  if (index>=params.words) { return; }
  let above=select(y-1u,params.n-1u,y==0u);
  let below=select(y+1u,0u,y+1u==params.n);
  if (params.rule==6152u) {
    let result=packedLife(packedHorizontal(above,x),packedHorizontal(y,x),packedHorizontal(below,x));
    destination[index]=select(result,result&params.tail,x+1u==params.stride);
    return;
  }
  let center=readWord(y,x);
  var count=vec4<u32>(0u,0u,0u,0u);
  count=accumulate(west(above,x),count);
  count=accumulate(readWord(above,x),count);
  count=accumulate(east(above,x),count);
  count=accumulate(west(y,x),count);
  count=accumulate(east(y,x),count);
  count=accumulate(west(below,x),count);
  count=accumulate(readWord(below,x),count);
  count=accumulate(east(below,x),count);
  var result=0u;
  for (var i=0u;i<9u;i=i+1u) {
    let gate=(params.rule>>i)&513u;
    if (gate!=0u) {
      var gateBits=count.w;
      if (i<8u) {
        gateBits=select(~count.x,count.x,(i&1u)!=0u)&
          select(~count.y,count.y,(i&2u)!=0u)&
          select(~count.z,count.z,(i&4u)!=0u)&~count.w;
      }
      var value=center;
      if (gate==1u) { value=~center; }
      if (gate==513u) { value=~0u; }
      result=result|(gateBits&value);
    }
  }
  if (x+1u==params.stride) { result=result&params.tail; }
  destination[index]=result;
}
`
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

    if (!gpuRun.pipeline) {
      gpuRun.pipeline = await scoped(async () => {
        const module = device.createShaderModule({ code: shader })
        if (typeof module.getCompilationInfo === 'function') {
          const info = await module.getCompilationInfo()
          const error = info.messages.find((message) => message.type === 'error')
          if (error)
            throw new Error('WGSL ' + error.lineNum + ':' + error.linePos + ' · ' + error.message)
        }
        return device.createComputePipeline({
          layout: 'auto',
          compute: { module, entryPoint: 'main' }
        })
      })
    }
    if (!gpuRun.buffers || gpuRun.buffers.words !== words) {
      const previous = gpuRun.buffers
      const buffers = await scoped(async () => {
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
        const uniform = device.createBuffer({ size: 32, usage: usage.UNIFORM | usage.COPY_DST })
        const bindGroups = [0, 1].map((i) =>
          device.createBindGroup({
            layout: gpuRun.pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: uniform } },
              { binding: 1, resource: { buffer: storage[i] } },
              { binding: 2, resource: { buffer: storage[1 - i] } }
            ]
          })
        )
        return { words, storage, readback, uniform, bindGroups, current: 0 }
      })
      gpuRun.buffers = buffers
      if (previous)
        for (const buffer of [...previous.storage, previous.readback, previous.uniform])
          buffer.destroy()
    }
    const buffers = gpuRun.buffers
    const operation = scoped(async () => {
      if (gpuRun._error) throw gpuRun._error
      device.queue.writeBuffer(
        buffers.uniform,
        0,
        new Uint32Array([n, stride, rule, words, tail, last, 0, 0])
      )
      let current = buffers.current
      if (data !== null) {
        device.queue.writeBuffer(buffers.storage[0], 0, data)
        current = 0
      }
      const encoder = device.createCommandEncoder()
      if (steps > 0) {
        // One pass carries every dispatch; WebGPU synchronizes between dispatches.
        const pass = encoder.beginComputePass()
        pass.setPipeline(gpuRun.pipeline)
        for (let t = 0; t < steps; t++) {
          pass.setBindGroup(0, buffers.bindGroups[current])
          pass.dispatchWorkgroups(dispatchX, dispatchY)
          current = 1 - current
        }
        pass.end()
      }
      if (!hasRender)
        encoder.copyBufferToBuffer(buffers.storage[current], 0, buffers.readback, 0, bytes)
      device.queue.submit([encoder.finish()])
      buffers.current = current
      // The queue lock is held while render runs, so render must use the
      // passed device and buffer directly instead of calling gpuRun again.
      if (hasRender) return await render(device, buffers.storage[current], n)
      await buffers.readback.mapAsync(mapRead)
      const result = new Uint32Array(words)
      try {
        result.set(new Uint32Array(buffers.readback.getMappedRange()))
      } finally {
        buffers.readback.unmap()
      }
      return result
    })
    if (gpuRun._loss) return await Promise.race([operation, gpuRun._loss])
    return await operation
  }

  // A worker reuses this function object, so serialize access to its buffers.
  const result = (gpuRun._queue || Promise.resolve()).then(execute)
  gpuRun._queue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}
if (typeof module !== 'undefined' && module.exports) module.exports = gpuRun
