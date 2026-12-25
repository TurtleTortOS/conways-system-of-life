let kernel = null
try {
  const bytes = Uint8Array.from(atob(sweepBytes), (ch) => ch.charCodeAt(0))
  kernel = new WebAssembly.Module(bytes)
} catch (err) {
  console.warn('Using JavaScript sweep', err)
}
let namedBoard, wideRun, playback, frameImage, framePixels
const $ = (id) => document.getElementById(id)
const board = $('board'),
  map = $('map'),
  ctx = map.getContext('2d')
const color = (key) =>
  getComputedStyle(document.body)
    .getPropertyValue('--' + key)
    .trim()
const keys = ['bg', 'empty', 'live', 'period', 'open']
const colors = keys.map(color)
const labels = ['Pending', 'Extinct', 'Static', 'Periodic', 'Unresolved']
const kinds = new Uint8Array(262144)
const times = new Uint32Array(kinds.length)
const choices = []
const cores = navigator.hardwareConcurrency || 1
$('threads').value = cores >= 32 ? 32 : cores >= 16 ? 8 : cores >= 4 ? 4 : 1
let rule = 8 + 12 * 512,
  initial,
  rows,
  next,
  sim,
  generation,
  timer
let workers = []
let previewMap = false
let finishChart
let seeded,
  page = 1n,
  pageCount = 1n,
  offset = 0n
const boardsMode = () => $('mode').value === 'boards'
const pageSize = () => map.width ** 2
const sampledIds = []
const sampling = () => $('scope').value === 'sample'
const mapId = (id) => (sampling() ? sampledIds[id] : offset + BigInt(id))
const timed = () => sampling() && $('timed').checked
let estimate = null
const space = () => pageCount * BigInt(pageSize())
function target() {
  if ($('scope').value === 'page') return BigInt(pageSize())
  if (!sampling()) return space()
  if (timed()) return estimate ?? space()
  // Preserve decimal precision even for spaces larger than Number.MAX_VALUE.
  const field = $('percent')
  if (!field.checkValidity()) return 0n
  const [digits, exponent = 0] = field.value.toLowerCase().split('e')
  const decimals = (digits.split('.')[1] || '').length
  const scale = 10n ** BigInt(2 + decimals - Number(exponent))
  return (space() * BigInt(digits.replace('.', ''))) / scale || 1n
}
function formatTotal(n) {
  const digits = String(n)
  return digits.length > 18
    ? digits[0] + '.' + digits.slice(1, 5) + 'e+' + (digits.length - 1)
    : n.toLocaleString()
}
function notation(id) {
  const digits = (mask) => [...'012345678'].filter((i) => mask & (1 << i)).join('')
  return 'B' + digits(id) + '/S' + digits(id >> 9)
}
for (const name of ['', 'Birth', 'Survival']) {
  const label = document.createElement('span')
  label.textContent = name
  $('rules').append(label)
  for (let i = 0; i < 9; i++) {
    const el = document.createElement(name ? 'input' : 'span')
    if (name) {
      el.type = 'checkbox'
      el.setAttribute('aria-label', name + ' ' + i)
      const bit = 1 << choices.length
      choices.push(el)
      el.onchange = () => {
        if (metaSession?.changeRule) {
          metaSession.changeRule(bit)
          return
        }
        invalidateBatch()
        rule ^= bit
        updateLarge()
        if (boardsMode()) clearMap()
        sim.setRule(rule)
        $('notation').textContent = notation(rule)
        if ($('forecast').checked) draw()
      }
    } else el.textContent = i
    $('rules').append(el)
  }
}
let age, fade
const historyPoints = [],
  speeds = []
function plot(id, points, max) {
  const c = $(id).getContext('2d')
  c.clearRect(0, 0, 480, 70)
  if (!points.length) return
  points[0].forEach((_, k) => {
    c.strokeStyle = k ? colors[3] : colors[2]
    c.lineWidth = 2
    c.beginPath()
    points.forEach((p, i) =>
      c.lineTo((i * 480) / Math.max(1, points.length - 1), 68 - (p[k] * 66) / max)
    )
    c.stroke()
  })
}
// Render straight from the packed simulation. After five empty frames a
// word's trails have faded, so its pixels can be left untouched.
function drawPacked(data, n, fresh, agesOn, trailsOn) {
  const colors = new Uint32Array(19)
  const transitions = new Uint8Array(38)
  for (let a = -6; a <= 12; a++) {
    colors[a + 6] =
      a > 0
        ? !agesOn || a < 3
          ? 0xff79f8b9
          : a < 7
            ? 0xffacdf76
            : 0xff8b7623
        : trailsOn && a > -6
          ? 0xff384627
          : 0xff101308
    transitions[a + 6] = fresh ? Math.max(-6, Math.min(0, a) - 1) + 6 : a + 6
    transitions[a + 25] = fresh ? Math.min(12, Math.max(0, a) + 1) + 6 : a + 6
  }
  let changed = 0,
    population = 0,
    i = 0,
    j = 0
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x += 32, j++) {
      const word = data[j],
        end = i + Math.min(32, n - x)
      if (!word && !fade[j]) {
        i = end
        continue
      }
      if (fresh) fade[j] = word ? 6 : fade[j] - 1
      let bits = word
      for (; i < end; i++, bits >>>= 1) {
        const live = bits & 1,
          prev = age[i] + 6
        population += live
        changed += live ^ Number(prev > 6)
        const state = transitions[prev + 19 * live]
        age[i] = state - 6
        framePixels[i] = colors[state]
      }
    }
  return [population, generation ? changed : 0]
}
function drawForecast(c, n) {
  const packed = playback?.forecast(rule)
  if (!packed) sim.step(rows, next)
  const stride = Math.ceil(n / 32),
    scale = framePixels ? 3 : 12
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x += 32) {
      const index = y * stride + (x >>> 5)
      const word = (row) => (n <= 32 ? row : Number((row >> BigInt(x)) & 0xffffffffn))
      const before = packed ? packed[0][index] : word(rows[y])
      const after = packed ? packed[1][index] : word(next[y])
      for (let changes = before ^ after; changes; changes &= changes - 1) {
        const bit = 31 - Math.clz32(changes & -changes)
        c.fillStyle = after & (1 << bit) ? colors[2] : colors[0]
        c.fillRect((x + bit) * scale + scale / 3, y * scale + scale / 3, scale / 3, scale / 3)
      }
    }
}
function draw() {
  const forecast = $('forecast').checked,
    n = rows.length
  const width = framePixels ? n * (forecast ? 3 : 1) : n * 12
  if (board.width !== width) board.width = board.height = width
  const c = board.getContext('2d')
  c.fillStyle = colors[0]
  c.fillRect(0, 0, board.width, board.height)
  let population = 0,
    changed = 0
  const fresh = historyPoints.at(-1)?.generation !== generation
  const agesOn = $('ages').checked,
    trailsOn = $('trails').checked
  if (playback) {
    ;[population, changed] = playback.draw(fresh, agesOn, trailsOn)
  } else
    rows.forEach((row, y) => {
      let word
      for (let x = 0; x < rows.length; x++) {
        if (!(x & 31)) {
          word = rows.length <= 32 ? row : Number(row & 0xffffffffn)
          if (rows.length > 32) row >>= 32n
        }
        const i = y * rows.length + x,
          live = !!(word & (1 << (x & 31)))
        if (fresh) {
          if (generation && live !== age[i] > 0) changed++
          age[i] = live
            ? Math.min(12, Math.max(0, age[i]) + 1)
            : Math.max(-6, Math.min(0, age[i]) - 1)
        }
        if (framePixels) {
          if (live) population++
          framePixels[i] = live
            ? !agesOn || age[i] < 3
              ? 0xff79f8b9
              : age[i] < 7
                ? 0xffacdf76
                : 0xff8b7623
            : trailsOn && age[i] > -6
              ? 0xff384627
              : 0xff101308
          continue
        }
        if (live) {
          population++
          c.fillStyle = !agesOn || age[i] < 3 ? colors[2] : age[i] < 7 ? '#76dfac' : '#23768b'
        } else if (trailsOn && age[i] > -6)
          c.fillStyle = ['', '#325747', '#274638', '#1e392e', '#172e25', '#10231c'][-age[i]]
        else continue
        c.fillRect(x * 12, y * 12, 11, 11)
      }
    })
  if (framePixels) {
    c.putImageData(frameImage, 0, 0)
    if (forecast) {
      c.imageSmoothingEnabled = false
      c.drawImage(board, 0, 0, n, n, 0, 0, width, width)
    }
  }
  if (forecast) drawForecast(c, n)
  if (fresh) {
    if (historyPoints.length >= 160) historyPoints.shift()
    historyPoints.push(Object.assign([population, changed], { generation }))
    plot('historyPlot', historyPoints, rows.length ** 2)
    $('stats').innerHTML =
      '<span style="color:var(--live)">Population ' +
      population +
      '</span> · <span style="color:var(--period)">Changed ' +
      changed +
      ' / frame</span>'
  }
  $('generation').value = 'Generation ' + generation
  updateTotal(rows.length, generation)
}
let pool,
  revision = 0
function diagnostics(
  workers = 0,
  method = gpuEnabled() ? 'WebGPU' : wideRun ? 'WASM packed rows' : 'JavaScript'
) {
  const text =
    cores +
    ' CPU threads · ' +
    workers +
    ' worker' +
    (workers === 1 ? '' : 's') +
    ' · SIMD ' +
    (kernel ? 'available' : 'unavailable') +
    ' · ' +
    method
  if ($('diagnostics').value === text) return
  $('diagnostics').value = text
  $('workerNote').textContent =
    'Browser reports ' +
    cores +
    ' CPU thread' +
    (cores === 1 ? '' : 's') +
    '. ' +
    (workers
      ? 'The simulator assigned ' + workers + ' worker' + (workers === 1 ? '' : 's') + '.'
      : 'No simulator workers assigned.') +
    ' These counts do not measure CPU utilization.'
}
function cancelJob() {
  diagnostics()
  revision++
  pool?.close()
  pool = null
  if ($('jump').textContent === 'Cancel') $('backend').value = 'WebAssembly · packed rows'
  $('jump').textContent = 'HashLife jump'
}
function invalidateBatch() {
  // Discard in-flight work on edits. A running frame will schedule its successor.
  if (timer) revision++
  else cancelJob()
}
function updateLarge() {
  diagnostics()
  const n = initial.length
  $('parallel').hidden = gpuEnabled() || !playback || rule !== 6152 || n % 128 !== 0
  $('jumpControls').hidden = !!(n & (n - 1))
  $('backend').value = gpuEnabled()
    ? 'WebGPU'
    : wideRun
      ? 'WebAssembly · packed rows'
      : 'JavaScript'
}
$('jump').onclick = async () => {
  if (pool && !timer) {
    cancelJob()
    updateLarge()
    return
  }
  pause()
  const steps = +$('jumpSteps').value
  const job = revision
  pool = largePool(kernel, rows.length, 1)
  $('jump').textContent = 'Cancel'
  diagnostics(1, 'HashLife')
  $('backend').value = 'HashLife…'
  try {
    let data,
      method = 'HashLife'
    try {
      data = await pool.hash(playback.snapshot(), steps)
    } catch (e) {
      if (job !== revision || e.message !== 'HashLife cache full') throw e
      // Restart from the untouched source. Never commit a partial jump.
      method = 'Cache full · SIMD'
      pool.close()
      const count = Math.min(16, cores, rows.length / 128)
      pool = largePool(kernel, rows.length, count)
      diagnostics(count, 'WASM parallel strips')
      data = playback.snapshot()
      for (let t = 0; t < steps; t += 64) {
        if (t % 1024 === 0)
          $('backend').value = method + ' · ' + Math.floor((t * 100) / steps) + '%'
        data = (await pool.bands(data, Math.min(64, steps - t), false)).data
        if (job !== revision) return
      }
    }
    if (job !== revision) return
    playback.commit(data)
    generation += steps
    draw()
    $('jump').textContent = 'HashLife jump'
    $('backend').value = method + ' · +' + steps
  } catch (e) {
    if (job === revision) {
      $('jump').textContent = 'HashLife jump'
      $('backend').value = e.message + ' · Board unchanged'
    }
  } finally {
    if (job === revision) cancelJob()
  }
}
$('strategy').onchange = () => {
  pause()
  updateLarge()
}
// Wall-clock throughput includes render time. Count logical board updates,
// never padding, halo recomputation or requested but unexecuted generations.
function formatRate(cells) {
  const units = ['', 'K', 'M', 'B', 'T', 'P']
  let unit = 0
  while (cells >= 1000 && unit < units.length - 1) {
    cells /= 1000
    unit++
  }
  return cells.toFixed(unit ? 2 : 0) + units[unit] + ' cells/s'
}
function meter(checked = 0, sustained = 0) {
  $('mapRate').value = $('cellRate').value = formatRate(checked)
  $('mapSustained').value = $('cellSustained').value = formatRate(sustained)
}
function updateTotal(n, ticks) {
  const total = (BigInt(n * n) * BigInt(ticks)).toLocaleString()
  $('mapTotal').value = $('cellTotal').value = total
}
function rateCounter() {
  const start = performance.now()
  let last = start,
    checks = 0,
    updates = 0
  return (cells, logical) => {
    checks += cells
    updates += logical
    const now = performance.now()
    if (now - last >= 400) {
      meter((checks * 1000) / (now - last), (updates * 1000) / (now - start))
      checks = 0
      last = now
    }
  }
}
function pause() {
  meter()
  cancelJob()
  cancelAnimationFrame(timer)
  timer = null
  $('play').textContent = 'Start'
}
function reset() {
  pause()
  historyPoints.length = 0
  age.fill(-6)
  displaySeed()
  generation = 0
  rows = initial.slice()
  if (playback) {
    playback.load(rows)
    fade.fill(0)
    framePixels.fill(0xff101308)
  }
  next = rows.slice()
  sim.setRule(rule)
  choices.forEach((box, i) => (box.checked = Boolean(rule & (1 << i))))
  $('notation').textContent = notation(rule)
  updateLarge()
  draw()
}
function gpuSimulatorEnabled() {
  return typeof gpuEnabled === 'function' && gpuEnabled()
}
function gpuSimulatorSnapshot(n) {
  if (playback) return playback.snapshot()
  const stride = Math.ceil(n / 32),
    data = new Uint32Array(n * stride)
  for (let y = 0; y < n; y++) {
    let row = BigInt.asUintN(n, BigInt(rows[y]))
    for (let x = 0; x < stride; x++) {
      data[y * stride + x] = Number(row & 0xffffffffn)
      row >>= 32n
    }
  }
  return data
}
function gpuSimulatorCommit(data, n) {
  if (playback) {
    playback.commit(data)
    return
  }
  const stride = Math.ceil(n / 32)
  for (let y = 0; y < n; y++) {
    let row = 0n
    for (let x = stride - 1; x >= 0; x--) row = (row << 32n) | BigInt(data[y * stride + x])
    row = BigInt.asUintN(n, row)
    rows[y] = n > 32 ? row : Number(row)
  }
}
async function advanceGPU(steps, job) {
  const n = rows.length,
    r = rule
  try {
    const data = await gpuRun(gpuSimulatorSnapshot(n), n, r, steps)
    if (job !== revision) return false
    gpuSimulatorCommit(data, n)
    generation += steps
    $('backend').value = 'WebGPU'
    return true
  } catch (error) {
    if (job !== revision) return false
    gpuFallback(error)
    updateLarge()
    return false
  }
}
function advance(steps = 1) {
  if (playback) playback.advance(rule, steps)
  else {
    if (wideRun) wideRun(rows, rule, steps, next)
    else sim.step(rows, next)
    ;[rows, next] = [next, rows]
  }
  generation += steps
}
$('play').onclick = () => {
  if (timer) return pause()
  cancelJob()
  const measure = rateCounter()
  const count = Math.min(16, Math.ceil(cores / 2), Math.floor(rows.length / 128))
  let last = performance.now(),
    credit = 0,
    budget = 1,
    sparse = true,
    probe = 0
  let gpuBatch = 1,
    frameMs = 0,
    prevFrame = 0,
    drawMs = 0
  async function frame(now) {
    const session = timer
    credit =
      rate === Infinity ? 10000 : credit + (Math.max(0, Math.min(now - last, 100)) * rate) / 1000
    last = now
    // rAF timestamps are vsync-aligned, so their interval reveals the refresh
    // rate. Fall instantly, recover slowly, and ignore background-tab stalls.
    const delta = now - prevFrame
    if (prevFrame && delta > 0 && delta < 100)
      frameMs = frameMs ? Math.min(delta, frameMs + (delta - frameMs) * 0.1) : delta
    prevFrame = now
    const cap = rows.length > 32 ? Math.max(1, Math.floor(8000000 / rows.length ** 2)) : 10000
    const mode = $('strategy').value,
      gpu = gpuSimulatorEnabled()
    if (
      !gpu &&
      !stroke &&
      !$('parallel').hidden &&
      count >= 2 &&
      mode !== 'single' &&
      credit >= 32 &&
      (mode !== 'auto' || rows.length >= 1024)
    ) {
      const job = revision,
        n = rows.length,
        start = performance.now()
      let data = playback.snapshot(),
        advanced = 0,
        checked = 0
      try {
        pool ??= largePool(kernel, n, count)
        // Synchronize at block boundaries. Never publish half a generation.
        do {
          const steps = Math.min(64, Math.floor(credit))
          const check = mode === 'sparse' || (mode === 'auto' && (sparse || probe++ % 32 === 0))
          diagnostics(count, check ? 'WASM adaptive tiles' : 'WASM dense strips')
          const result = await pool.bands(data, steps, check)
          if (job !== revision) {
            if (timer === session) timer = requestAnimationFrame(frame)
            return
          }
          data = result.data
          // Each worker also evolves two shrinking borders of overlap.
          const work = n * steps * (n + count * (steps - 1))
          checked += work - result.skipped
          if (check) sparse = result.skipped > work / 4
          advanced += steps
          credit -= steps
        } while (credit >= 32 && performance.now() - start < 16)
        playback.commit(data)
        generation += advanced
        measure(checked, n * n * advanced)
        $('backend').value =
          'SIMD × ' +
          count +
          (mode === 'sparse' || (mode === 'auto' && sparse) ? ' · adaptive' : ' · dense')
        draw()
      } catch (e) {
        if (job === revision) {
          pause()
          $('backend').value = e.message
        }
        return
      }
      credit %= 1
      timer = requestAnimationFrame(frame)
      return
    }
    if (pool) {
      cancelJob()
      updateLarge()
    }
    const steps = Math.min(gpu || playback ? budget : cap, Math.floor(credit))
    if (!gpu) credit %= 1
    if (gpu && credit >= 1) {
      const job = revision,
        n = rows.length,
        start = performance.now()
      // Fill most of the refresh interval with GPU work, leaving room for
      // draw() and input. Batches adapt to the measured throughput so one
      // upload and readback amortizes over many generations.
      const windowMs = Math.max(1, (frameMs || 16.7) * 0.9 - drawMs)
      let advanced = 0
      do {
        const batch = Math.max(1, Math.min(gpuBatch, Math.floor(credit)))
        const tick = performance.now()
        if (!(await advanceGPU(batch, job))) {
          if (job !== revision) {
            credit %= 1
            if (timer === session) {
              if (advanced) {
                draw()
                measure(advanced * n * n, advanced * n * n)
              }
              timer = requestAnimationFrame(frame)
            }
            return
          }
          // The device failed; gpuFallback already restored the CPU engine.
          break
        }
        const elapsed = performance.now() - tick
        advanced += batch
        credit -= batch
        // Size the next batch to fill a frame at the measured rate, with
        // hysteresis so the batch size does not oscillate.
        const target = Math.max(1, Math.round((batch * windowMs) / Math.max(0.05, elapsed)))
        gpuBatch = Math.max(1, Math.min(65536, Math.round(gpuBatch + (target - gpuBatch) * 0.5)))
      } while (
        credit >= 1 &&
        job === revision &&
        timer === session &&
        performance.now() - start < windowMs
      )
      credit %= 1
      if (advanced) {
        const painted = performance.now()
        draw()
        drawMs = drawMs
          ? drawMs * 0.8 + (performance.now() - painted) * 0.2
          : performance.now() - painted
        measure(advanced * n * n, advanced * n * n)
        if (timer === session) timer = requestAnimationFrame(frame)
        return
      }
    }
    if (wideRun && steps) {
      const start = performance.now()
      advance(steps)
      // Aim for 10 ms of simulation work, leaving time for paint and input.
      budget = Math.min(
        10000,
        budget * 2,
        Math.max(1, Math.floor((steps * 10) / Math.max(0.05, performance.now() - start)))
      )
    } else for (let i = 0; i < steps; i++) advance()
    if (steps) {
      draw()
      measure(steps * rows.length ** 2, steps * rows.length ** 2)
    }
    timer = requestAnimationFrame(frame)
  }
  timer = requestAnimationFrame(frame)
  $('play').textContent = 'Pause'
}
// Each detent is a predictable 1, 2 or 5 multiple. Exact targets can be typed.
const stops = [
  1,
  2,
  5,
  10,
  20,
  50,
  100,
  200,
  500,
  1000,
  2000,
  5000,
  10000,
  20000,
  50000,
  100000,
  Infinity
]
let rate = 10,
  lastLimit = 10
function speed(value) {
  rate = value
  const max = !Number.isFinite(rate)
  $('speed').value = max ? stops.length - 1 : stops.findIndex((v) => v >= rate)
  $('speed').setAttribute(
    'aria-valuetext',
    max ? 'Maximum' : rate.toLocaleString() + ' generations per second'
  )
  $('maxSpeed').setAttribute('aria-pressed', max)
  if (!max) lastLimit = rate
  $('rate').value = max ? '' : rate
}
$('speed').oninput = () => speed(stops[+$('speed').value])
$('rate').onchange = () => speed($('rate').checkValidity() ? +$('rate').value : 10)
$('maxSpeed').onclick = () => speed(rate === Infinity ? lastLimit : Infinity)
speed(10)
$('step').onclick = async () => {
  pause()
  const job = revision
  if (gpuSimulatorEnabled()) {
    if (await advanceGPU(1, job)) {
      draw()
      return
    }
    if (job !== revision) return
  }
  advance()
  draw()
}
$('reset').onclick = reset

function stop() {
  if (finishChart) finishChart()
  finishChart = null
  workers.forEach((w) => w.terminate())
  workers = []
  if ($('progress').value === 'Measuring boards per second…') $('progress').value = 'Stopped'
  $('run').textContent = 'Run'
  $('threads').disabled = false
  $('limit').disabled = false
  $('scope').disabled = $('percent').disabled = $('timed').disabled = false
  for (const button of $('scopeButtons').children) button.disabled = false
}
function clearMap() {
  stop()
  estimate = null
  $('applyLimit').disabled = true
  $('curveInfo').value = ''
  plot('curve', [], 100)
  previewMap = false
  kinds.fill(0)
  times.fill(0)
  speeds.length = 0
  plot('speedPlot', speeds, 1)
  $('eta').value = ''
  $('status').value = seeded.length > 32 ? (kernel ? 'Wide · WASM' : 'Wide · JS') : ''
  $('peek').hidden = true
  $('export').disabled = true
  ctx.clearRect(0, 0, 512, 512)
  sampledIds.length = 0
  $('bar').value = 0
  const total = target()
  $('run').disabled = !total
  $('progress').value = total
    ? '0 / ' + formatTotal(total)
    : 'Enter a percentage above 0 and up to 100.'
  showPage()
  $('inspect').textContent = ''
  $('breakdown').hidden = true
  $('legend').replaceChildren()
}
function showPage() {
  $('pages').hidden = pageCount === 1n || $('scope').value !== 'page'
  $('fraction').hidden = !sampling() || timed()
  $('timedLabel').hidden = !sampling()
  for (const id of ['mode', 'scope'])
    for (const button of $(id + 'Buttons').children) {
      button.setAttribute('aria-pressed', button.value === $(id).value)
      button.disabled = $(id).disabled
    }
  if (timed() && estimate === null) {
    $('coverage').value = '10 s sample · Calibrates on Run'
    $('progress').value = 'Ready'
    return
  }
  map.setAttribute(
    'aria-label',
    sampling()
      ? 'Randomly sampled starting boards'
      : boardsMode()
        ? 'Starting boards in Gray code order'
        : 'Birth mask across, survival mask down'
  )
  if (sampling()) {
    $('coverage').value =
      notation(rule) +
      ' · ' +
      formatTotal(target()) +
      ' boards from 2^' +
      seeded.length ** 2 +
      ' · Sample page ' +
      page
    return
  }
  $('page').value = String(page)
  $('prev').disabled = page === 1n
  $('nextPage').disabled = page === pageCount
  $('coverage').value = boardsMode()
    ? notation(rule) +
      ' · ' +
      pageSize().toLocaleString() +
      ' boards/page · ' +
      (pageCount === 1n
        ? 'Complete space'
        : 'Page ' +
          page +
          ' of ' +
          (pageCount > 1000000000n ? '2^' + (seeded.length ** 2 - 18) : pageCount))
    : ''
}
function setPage(id) {
  page = id < 1n ? 1n : id > pageCount ? pageCount : id
  offset = (page - 1n) * BigInt(pageSize())
  clearMap()
  initial = configuration(seeded, offset, blank(seeded.length))
  reset()
}
$('prev').onclick = () => setPage(page - 1n)
$('nextPage').onclick = () => setPage(page + 1n)
$('page').onchange = () =>
  setPage(/^\d{1,4933}$/.test($('page').value) ? BigInt($('page').value) : page)
$('page').onkeydown = (e) => {
  if (e.key === 'Enter') e.target.blur()
}
function blank(n) {
  return n > 32 ? Array(n).fill(0n) : new Uint32Array(n)
}
function bitAt(x) {
  return rows.length > 32 ? 1n << BigInt(x) : 1 << x
}
function seedState(value) {
  let state = 0
  for (const digit of value) state = (Math.imul(state, 10) + Number(digit)) >>> 0
  // Mix high digits too, while preserving the original 32-bit seed sequence.
  if (BigInt(value) > 0xffffffffn)
    for (const digit of value) state = Math.imul(state ^ digit.charCodeAt(0), 16777619) >>> 0
  return state
}
function sizeHint() {
  const n = +$('size').value
  const valid = $('size').checkValidity()
  $('size').setAttribute('aria-invalid', !valid)
  $('sizeNote').classList.toggle('warning', !valid || n > 2048)
  $('sizeNote').value = !valid
    ? 'Enter a whole number from 4 to 65,536. The current board is unchanged.'
    : n > 2048
      ? 'Map mode · ' +
        Math.ceil((n * Math.ceil(n / 32) * 8) / 1048576).toLocaleString() +
        ' MiB for two boards · Lower-end devices may struggle · Exit to return'
      : 'Size 4–65,536 · Above 2,048 opens a temporary map'
  return valid
}
$('size').oninput = sizeHint
$('size').onkeydown = (e) => {
  if (e.key === 'Enter') e.target.blur()
}
function configure(grid) {
  if (!sizeHint()) return
  if (+$('size').value > 2048) {
    const side = +$('size').value
    $('size').value = rows.length
    sizeHint()
    if (!kernel) {
      $('sizeNote').value = 'Large boards need WebAssembly SIMD.'
      return
    }
    if ($('focus').open) exitMap()
    openMap(null, side)
    return
  }
  for (const id of ['seed', 'limit']) {
    const field = $(id)
    if (!field.value || !field.checkValidity()) field.value = field.defaultValue
  }
  namedBoard = null
  $('fileStatus').value = ''
  const n = +$('size').value
  let state = seedState($('seed').value)
  const randomWord = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0)
  initial = blank(n).map(() => {
    if (n <= 32) return randomWord() >>> (32 - n)
    let row = 0n
    for (let x = 0; x < n; x += 32) row = (row << 32n) | BigInt(randomWord())
    return BigInt.asUintN(n, row)
  })
  if (grid instanceof Uint32Array || Array.isArray(grid)) initial = grid
  seeded = initial
  $('seed').placeholder = 'Custom'
  if (grid instanceof Uint32Array || Array.isArray(grid)) $('seed').value = ''
  page = 1n
  offset = 0n
  map.width = map.height = boardsMode() && n === 4 ? 256 : 512
  pageCount = boardsMode() ? (1n << BigInt(n * n)) / BigInt(pageSize()) : 1n
  $('scopeControls').hidden = !boardsMode()
  $('scope').value = 'page'
  clearMap()
  wideRun = n > 32 && kernel ? wideEngine(new WebAssembly.Instance(kernel).exports, n) : null
  $('backend').value = gpuEnabled()
    ? 'WebGPU'
    : wideRun
      ? 'WebAssembly · packed rows'
      : 'JavaScript'
  $('boardZoom').selectedIndex = 0
  if (!$('focus').open) board.style.width = '100%'
  playback = n > 128 && wideRun ? wideRun.playback(drawPacked) : null
  age = new Int8Array(n * n)
  board.width = board.height = n > 128 ? n : n * 12
  frameImage = n > 128 ? board.getContext('2d').createImageData(n, n) : null
  fade = frameImage ? new Uint8Array(n * Math.ceil(n / 32)) : null
  framePixels = frameImage ? new Uint32Array(frameImage.data.buffer) : null
  $('sweepPanel').hidden = n > 128
  $('largeNote').hidden = n <= 128
  sim = life(n)
  $('mapOTCA').disabled = !kernel
  $('metaSize').value = kernel ? '' : 'OTCA requires WebAssembly SIMD'
  reset()
  if ($('focus').open) refreshMap()
}
$('size').onchange = $('seed').onchange = configure
$('mode').onchange = () => configure($('seed').value ? null : seeded)
$('scope').onchange = () => setPage(1n)
$('percent').oninput = () => setPage(1n)
$('limit').onchange = () => {
  if (!$('limit').checkValidity() || !$('limit').value) $('limit').value = $('limit').defaultValue
  clearMap()
}
for (const [id, names] of [
  ['mode', ['Rules', 'Boards']],
  ['scope', ['Current page', 'Random sample', 'All pages']]
]) {
  names.forEach((name, i) => {
    const button = document.createElement('button')
    button.textContent = name
    button.value = $(id).options[i].value
    button.onclick = () => {
      $(id).value = button.value
      $(id).onchange()
    }
    $(id + 'Buttons').append(button)
  })
}
$('timed').onchange = () => setPage(1n)
$('applyLimit').onclick = () => {
  $('limit').value = $('applyLimit').value
  clearMap()
}
configure()
function index(event) {
  const box = map.getBoundingClientRect()
  const id =
    Math.min(
      map.width - 1,
      Math.max(0, Math.floor((map.width * (event.clientX - box.left)) / box.width))
    ) +
    map.width *
      Math.min(
        map.height - 1,
        Math.max(0, Math.floor((map.height * (event.clientY - box.top)) / box.height))
      )
  return previewMap ? (id & ~(7 * 512 + 7)) + 4 * 512 + 4 : id
}
map.onmousemove = (event) => {
  const id = index(event)
  if (mapId(id) == null) {
    $('inspect').textContent = ''
    $('peek').hidden = true
    return
  }
  $('inspect').textContent =
    (boardsMode() ? 'Board ' + mapId(id) : notation(id)) +
    ' / ' +
    labels[kinds[id]] +
    (times[id] ? ' · ' + times[id] + ' gen' : '')
  const preview = boardsMode()
    ? configuration(seeded, mapId(id), blank(seeded.length))
    : seeded.slice()
  const engine = life(preview.length),
    scratch = preview.slice()
  engine.setRule(boardsMode() ? rule : id)
  for (let j = 0; j < Math.min(times[id] || 8, 8); j++) {
    engine.step(preview, scratch)
    for (let i = 0; i < preview.length; i++) preview[i] = scratch[i]
  }
  $('inspect').textContent += ' · Preview at ' + Math.min(times[id] || 8, 8)
  const c = $('peek').getContext('2d')
  $('peek').hidden = false
  c.canvas.width = c.canvas.height = preview.length
  c.fillStyle = colors[2]
  preview.forEach((row, y) => {
    for (let x = 0; x < preview.length; x++) if (row & bitAt(x)) c.fillRect(x, y, 1, 1)
  })
}
map.onclick = (event) => {
  const id = index(event)
  if (mapId(id) == null) return
  if (boardsMode()) initial = configuration(seeded, mapId(id), blank(seeded.length))
  else rule = id
  reset()
}

const workerURL = URL.createObjectURL(
  new Blob(
    [
      wideEngine.toString(),
      '\n',
      configuration.toString(),
      '\n',
      life.toString(),
      '\n(',
      sweep.toString(),
      ')()'
    ],
    { type: 'text/javascript' }
  )
)
$('run').onclick = () => runSweep()
function runSweep(measured = null) {
  if (workers.length) return stop()
  if ($('scope').value === 'page') clearMap()
  else setPage(1n)
  estimate = measured
  const calibrating = timed() && measured === null
  const total = calibrating ? BigInt(pageSize()) : target()
  const sample = sampling() ? { space: space(), total } : null
  const backend = kernel
  const fixed = boardsMode() ? rule : null
  $('scope').disabled = $('percent').disabled = $('timed').disabled = true
  showPage()
  if (calibrating) $('progress').value = 'Measuring boards per second…'
  pause()
  $('run').textContent = 'Stop'
  $('limit').disabled = true
  $('threads').disabled = true
  const count = Math.min(
    Math.ceil(Number(total) / (seeded.length > 32 ? 1 : 256)),
    Math.max(1, Math.min(32, Math.floor(+$('threads').value) || 1))
  )
  const totals = [0n, 0n, 0n, 0n, 0n]
  const legend = labels.map((label, i) => {
    if (!i) return
    const row = document.createElement('div')
    row.style.setProperty('--key', colors[i])
    row.append(label, document.createElement('b'), document.createElement('output'))
    $('legend').append(row)
    return row
  })
  const limit = +$('limit').value
  const histogram = new Float64Array(limit + 1)
  const bins = new Float64Array(121)
  const logLimit = Math.log1p(limit)
  let resolved = 0,
    sumTime = 0
  function curve(final) {
    let count = 0
    const points = Array.from(bins, (n) => [(100 * (count += n)) / Number(done)])
    plot('curve', points, 100)
    const threshold = Math.ceil(Number(done) * 0.995)
    let cutoff = 0
    if (final && resolved >= threshold) {
      let cumulative = 0
      while (cumulative < threshold) cumulative += histogram[++cutoff]
      $('applyLimit').disabled = false
      $('applyLimit').value = cutoff
    }
    $('curveInfo').value =
      '0 → ' +
      limit +
      ' gen · ' +
      ((100 * resolved) / Number(done)).toFixed(2) +
      '% resolved · Mean ' +
      (resolved ? (sumTime / resolved).toFixed(1) : 'n/a') +
      ' gen (resolved only)' +
      (final ? (cutoff ? ' · 99.5% by ' + cutoff : ' · 99.5% not reached') : '')
  }
  let lastChart = -Infinity
  function drawChart(ms) {
    // At most ten redraws per second, plus the final or stopped snapshot.
    if (done !== total && ms - lastChart < 100) return
    if (Number.isFinite(ms)) {
      const speed = (Number(steps) * seeded.length ** 2) / (ms * 1e6)
      if (!speeds.length) speeds.push([0])
      if (speeds.length === 160) speeds.shift()
      speeds.push([speed])
      plot('speedPlot', speeds, Math.max(1, ...speeds.flat()))
      $('status').value = formatRate(speed * 1e9)
      const seconds = ((ms / 1000) * Number(total - done)) / Number(done)
      $('eta').value =
        done === total
          ? 'Complete'
          : !isFinite(seconds) || seconds > 3.16e9
            ? 'Over 100 years remaining'
            : seconds > 86400
              ? Math.ceil(seconds / 86400) + ' days remaining'
              : Math.ceil(seconds) + ' s remaining'
    } else $('eta').value = 'Stopped'
    curve(done === total)
    lastChart = ms
    let sum = 0n
    const slices = []
    for (let i = 1; i < totals.length; i++) {
      const start = (Number(sum) / Number(done)) * 100
      sum += totals[i]
      const pct = (Number(totals[i]) / Number(done)) * 100
      legend[i].querySelector('b').textContent = totals[i].toLocaleString()
      legend[i].querySelector('output').value =
        pct > 0 && pct < 0.1 ? '<0.1%' : pct.toFixed(1) + '%'
      if (totals[i])
        slices.push(colors[i] + ' ' + start + '% ' + (Number(sum) / Number(done)) * 100 + '%')
    }
    $('pie').style.background =
      slices.length === 1 ? slices[0].split(' ')[0] : 'conic-gradient(' + slices.join(',') + ')'
    $('breakdown').hidden = false
  }
  // Scale enormous counts before converting to a progress fraction.
  const shift = BigInt(Math.max(0, total.toString(2).length - 1022))
  let done = 0n,
    steps = 0n,
    nextBase = 0,
    warmTime = 0,
    warmCount = 0n
  let remaining = Math.min(pageSize(), Number(total))
  function dispatch(worker, init) {
    if (nextBase >= remaining) return
    const batch = seeded.length > 32 ? 1 : 256
    const length = Math.min(batch, remaining - nextBase)
    worker.postMessage({ ...init, base: nextBase, offset, length })
    nextBase += length
  }
  finishChart = () => {
    if (!calibrating && done && done < total) drawChart(Infinity)
  }
  const startTime = performance.now()
  for (let i = 0; i < count; i++) {
    const worker = new Worker(workerURL)
    workers.push(worker)
    worker.onerror = () => {
      stop()
      $('progress').value = 'Worker error'
    }
    worker.onmessage = ({ data }) => {
      if (!workers.includes(worker)) return
      if (calibrating) {
        done += BigInt(data.results.length)
        const elapsed = performance.now() - startTime
        if (!warmTime && elapsed >= 150 && elapsed < 500) {
          warmTime = elapsed
          warmCount = done
        }
        if (elapsed >= 800) {
          const projected = BigInt(
            Math.max(1, Math.round((Number(done - warmCount) * 10000) / (elapsed - warmTime)))
          )
          stop()
          runSweep(projected > space() ? space() : projected)
        } else {
          // Recycle calibration batches with fresh random draws.
          nextBase %= remaining
          dispatch(worker)
        }
        return
      }
      dispatch(worker)
      if (data.ids)
        for (let i = 0; i < data.ids.length; i++) sampledIds[data.base + i] = data.ids[i]
      times.set(data.times, data.base)
      kinds.set(data.results, data.base)
      $('export').disabled = false
      for (let i = 0; i < data.results.length; i++) {
        const kind = data.results[i],
          t = data.times[i]
        totals[kind]++
        if (kind !== 4) {
          resolved++
          sumTime += t
          histogram[t]++
          bins[Math.ceil(120 * (Math.log1p(t) / logLimit))]++
        }
      }
      const y = Math.floor(data.base / map.width)
      paintRow(y)
      done += BigInt(data.results.length)
      steps += BigInt(data.steps)
      const ms = performance.now() - startTime
      $('bar').value = Number(done >> shift) / Number(total >> shift)
      $('progress').value =
        done.toLocaleString() +
        ' / ' +
        formatTotal(total) +
        ' · ' +
        ms.toFixed(1) +
        ' ms · ' +
        steps.toLocaleString() +
        ' generations · ' +
        formatRate((Number(steps) * initial.length ** 2 * 1000) / ms) +
        ' · ' +
        (backend ? (seeded.length > 32 ? 'WASM' : 'SIMD') : 'JS') +
        ' × ' +
        count
      drawChart(ms)
      if (done === total) stop()
      else if (done % BigInt(pageSize()) === 0n) {
        page++
        offset += BigInt(pageSize())
        showPage()
        kinds.fill(0)
        times.fill(0)
        $('export').disabled = true
        ctx.clearRect(0, 0, map.width, map.height)
        $('inspect').textContent = ''
        sampledIds.length = 0
        remaining = Math.min(pageSize(), Number(total - done))
        nextBase = 0
        workers.forEach((w) => dispatch(w))
      }
    }
    dispatch(worker, { kernel: backend, seed: seeded, fixed, sample, limit: +$('limit').value })
  }
}

// The backdrop evolves independently of the selected simulator rule.
function background() {
  const canvas = $('field'),
    c = canvas.getContext('2d')
  let a,
    b,
    w,
    h,
    paused = matchMedia('(prefers-reduced-motion: reduce)').matches
  function tick() {
    if (document.hidden || $('focus').open) return
    c.clearRect(0, 0, canvas.width, canvas.height)
    c.fillStyle = '#224537'
    for (let y = 0; y < h; y++) {
      const up = ((y + h - 1) % h) * w,
        down = ((y + 1) % h) * w
      for (let x = 0; x < w; x++) {
        const l = (x + w - 1) % w,
          r = (x + 1) % w,
          i = y * w + x
        const n =
          a[up + l] +
          a[up + x] +
          a[up + r] +
          a[y * w + l] +
          a[y * w + r] +
          a[down + l] +
          a[down + x] +
          a[down + r]
        b[i] = n === 3 || (n === 2 && a[i])
        if (a[i]) c.fillRect(x * 10, y * 10, 9, 9)
      }
    }
    ;[a, b] = [b, a]
  }
  function resize() {
    canvas.width = innerWidth
    canvas.height = innerHeight
    w = Math.ceil(innerWidth / 10)
    h = Math.ceil(innerHeight / 10)
    a = Uint8Array.from({ length: w * h }, () => Math.random() < 0.31)
    b = a.slice()
    tick()
  }
  function label() {
    $('motion').textContent = (paused ? 'Play' : 'Pause') + ' background'
  }
  $('motion').onclick = () => {
    paused = !paused
    label()
  }
  label()
  resize()
  addEventListener('resize', resize)
  setInterval(() => {
    if (!paused) tick()
  }, 1000 / 3)
}
background()

// A named tile has a 2048-cell pitch and a five-cell margin on each side.
function loadOTCA(name) {
  const grid = blank(2048)
  const body = $(name === 'otca' ? 'otcaData' : 'otcaOffData')
    .textContent.split('B3/S23')[1]
    .replace(/\s/g, '')
  let x = 0,
    y = 0
  for (const [, count, op] of body.matchAll(/(\d*)([bo$])/g)) {
    const length = Number(count || 1)
    if (op === '$') {
      y += length
      x = 0
      continue
    }
    if (op === 'o')
      for (let j = 0; j < length; j++) grid[(y - 5) & 2047] |= 1n << BigInt((x + j - 5) & 2047)
    x += length
  }
  rule = 6152
  $('size').value = 2048
  configure(grid)
  namedBoard = { grid, name }
  displaySeed()
}
function displaySeed() {
  const code = encode(initial)
  $('code').value = code
  $('code').placeholder = code ? '' : 'Use Save board'
  $('share').disabled = $('copy').disabled = !code
  $('credit').hidden = !code.startsWith('otca')
  $('credit').href =
    'https://www.conwaylife.com/patterns/otcametapixel' +
    (code === 'otca-off' ? 'off' : '') +
    '.rle'
}
function encode(grid) {
  const n = grid.length
  if (grid === namedBoard?.grid) return namedBoard.name
  if (n > 32 && grid === seeded && $('seed').value) return 'r' + n + '-' + $('seed').value
  if (n > 128) {
    // Encode sparse drawings as base-36 cell indices. Bound clipboard use.
    const cells = []
    for (let y = 0; y < n; y++) {
      let row = grid[y]
      while (row) {
        if (cells.length >= 300) return ''
        const bit = row & -row
        cells.push((y * n + bit.toString(2).length - 1).toString(36))
        row ^= bit
      }
    }
    return 's' + n + '-' + cells.join('.')
  }
  return n + '-' + grid.reduceRight((v, row) => (v << BigInt(n)) | BigInt(row), 0n).toString(16)
}
function loadCode(code) {
  if (code === 'otca' || code === 'otca-off') {
    loadOTCA(code)
    return true
  }
  const short = /^([rs])(\d{1,4})-(.*)$/.exec(code)
  if (short) {
    const [, type, size, data] = short,
      n = Number(size)
    if (n < 4 || n > 2048) return false
    if (type === 'r') {
      if (!/^\d{1,1024}$/.test(data)) return false
      $('seed').value = data
      $('size').value = n
      configure()
    } else {
      if (n <= 128 || data.length > 1800) return false
      const grid = blank(n)
      for (const cell of data ? data.split('.') : []) {
        const i = parseInt(cell, 36)
        if (!/^[0-9a-z]{1,5}$/.test(cell) || i >= n * n) return false
        grid[Math.floor(i / n)] |= 1n << BigInt(i % n)
      }
      $('size').value = n
      configure(grid)
    }
    return true
  }
  const n = Number(code.split('-', 1)[0])
  if (n > 128 && n <= 2048 && Number.isInteger(n)) {
    const width = Math.ceil(n / 4),
      hex = code.slice(String(n).length + 1)
    if (!code.startsWith(n + '-') || hex.length !== width * n || !/^[a-f0-9]+$/i.test(hex))
      return false
    const grid = Array.from({ length: n }, (_, i) =>
      BigInt('0x' + hex.slice(i * width, (i + 1) * width))
    ).reverse()
    if (grid.some((row) => row >> BigInt(n))) return false
    $('size').value = n
    configure(grid)
    return true
  }
  if (!/^(?:[4-9]|[1-9]\d|1[01]\d|12[0-8])-[a-f0-9]{1,4096}$/i.test(code)) return false
  const [size, hex] = code.split('-')
  let bits = BigInt('0x' + hex)
  if (bits >> BigInt(size * size)) return false
  $('size').value = size
  const grid = blank(+size).map(() => {
    const row = BigInt.asUintN(+size, bits)
    bits >>= BigInt(size)
    return +size > 32 ? row : Number(row)
  })
  configure(grid)
  return true
}
$('code').onchange = () => {
  if (!loadCode($('code').value.trim())) $('code').value = encode(initial)
}
$('code').onkeydown = (e) => {
  if (e.key === 'Enter') e.target.blur()
}
async function copy(id, text) {
  const original = $(id).textContent
  try {
    await navigator.clipboard.writeText(text)
    $(id).textContent = 'Copied'
    setTimeout(() => ($(id).textContent = original), 1200)
  } catch {
    prompt('Copy', text)
  }
}
$('copy').onclick = () => copy('copy', encode(initial))
$('share').onclick = () =>
  copy(
    'share',
    location.href.split('#')[0] + '#' + encode(initial) + '/' + rule + '/' + $('limit').value
  )
function restore() {
  const [code, r, limit] = location.hash.slice(1).split('/')
  if (!/^\d+$/.test(r) || +r > 262143 || !loadCode(code)) return
  rule = +r
  if (/^\d+$/.test(limit) && +limit >= 1 && +limit <= 1e6) $('limit').value = limit
  clearMap()
  reset()
}
addEventListener('hashchange', restore)
restore()
$('clear').onclick = () => configure(blank(rows.length))
$('pattern').onchange = () => {
  if ($('pattern').value.startsWith('otca')) {
    const name = $('pattern').value
    $('pattern').selectedIndex = 0
    loadOTCA(name)
    return
  }
  const patterns = [[2, 4, 7], [7], [14, 7], [6, 3, 2]]
  const pattern = patterns[$('pattern').selectedIndex - 1]
  if (!pattern) return
  const grid = blank(rows.length)
  pattern.forEach(
    (r, y) =>
      (grid[y + Math.floor((rows.length - pattern.length) / 2)] =
        rows.length > 32
          ? BigInt(r) << BigInt(Math.floor((rows.length - 3) / 2))
          : r << Math.floor((rows.length - 3) / 2))
  )
  configure(grid)
  $('pattern').selectedIndex = 0
}
$('boardZoom').onchange = () => {
  const view = $('boardView')
  const x = (view.scrollLeft + view.clientWidth / 2) / board.clientWidth
  const y = (view.scrollTop + view.clientHeight / 2) / board.clientHeight
  board.style.width = parseInt($('boardZoom').value) * 100 + '%'
  view.scrollLeft = board.clientWidth * x - view.clientWidth / 2
  view.scrollTop = board.clientHeight * y - view.clientHeight / 2
}
function point(e) {
  const rect = board.getBoundingClientRect()
  const cell = (v) => Math.max(0, Math.min(rows.length - 1, Math.floor(v * rows.length)))
  return [cell((e.clientX - rect.left) / rect.width), cell((e.clientY - rect.top) / rect.height)]
}
let stroke
function paint(e) {
  if (!stroke || e.pointerId !== stroke.id) return
  if (gpuSimulatorEnabled()) invalidateBatch()
  if (playback && e.type !== 'pointerdown') playback.read(rows)
  const [x, y] = point(e)
  const steps = Math.max(1, Math.abs(x - stroke.x), Math.abs(y - stroke.y))
  for (let i = 1; i <= steps; i++) {
    const col = Math.round(stroke.x + ((x - stroke.x) * i) / steps)
    const row = Math.round(stroke.y + ((y - stroke.y) * i) / steps)
    if (stroke.erase) rows[row] &= ~bitAt(col)
    else rows[row] |= bitAt(col)
  }
  stroke.x = x
  stroke.y = y
  if (playback) playback.load(rows)
  initial = seeded = rows.slice()
  displaySeed()
  if (historyPoints.at(-1)?.generation === generation) historyPoints.pop()
  draw()
}
board.onpointerdown = (e) => {
  if (!e.isPrimary || e.button !== 0) return
  invalidateBatch()
  const [x, y] = point(e)
  if (playback) playback.read(rows)
  board.setPointerCapture(e.pointerId)
  stroke = { id: e.pointerId, x, y, erase: rows[y] & bitAt(x) }
  $('seed').value = ''
  page = 1n
  offset = 0n
  clearMap()
  paint(e)
}
board.onpointermove = paint
board.onlostpointercapture = () => (stroke = null)
$('forecast').onchange = $('ages').onchange = $('trails').onchange = draw

function rgba(hex) {
  const rgb = parseInt(hex.slice(1), 16)
  return (0xff000000 | ((rgb & 255) << 16) | (rgb & 0xff00) | (rgb >>> 16)) >>> 0
}
const palette = colors.map(rgba)
const heat = Uint32Array.from({ length: 256 }, (_, i) => {
  const [a, b] =
    i < 128
      ? [
          [24, 53, 83],
          [32, 185, 174]
        ]
      : [
          [32, 185, 174],
          [255, 223, 104]
        ]
  return a.reduce(
    (v, x, j) => v | (Math.round(x + ((b[j] - x) * (i % 128)) / 127) << (8 * j)),
    0xff000000
  )
})
const scan = ctx.createImageData(512, 1),
  pixel = new Uint32Array(scan.data.buffer)
function paintRow(y) {
  const filter = $('filter').selectedIndex,
    resolution = $('view').selectedIndex
  const scale = 255 / Math.log1p(+$('limit').value)
  for (let x = 0; x < map.width; x++) {
    const id = previewMap ? ((y & ~7) + 4) * 512 + (x & ~7) + 4 : y * map.width + x,
      k = kinds[id]
    pixel[x] =
      filter && k !== filter
        ? palette[0]
        : resolution && k && k !== 4
          ? heat[Math.round(Math.log1p(times[id]) * scale)]
          : palette[k]
  }
  ctx.putImageData(scan, 0, y)
}
$('view').onchange = $('filter').onchange = () => {
  $('scale').hidden = !$('view').selectedIndex
  for (let y = 0; y < map.width; y++) paintRow(y)
}
$('zoom').onchange = () => (map.style.width = parseInt($('zoom').value) * 100 + '%')
$('export').onclick = () => {
  const csv = ['board_id,rule,outcome,generations,board_seed']
  const seed = encode(seeded)
  for (let i = 0; i < pageSize(); i++)
    if (kinds[i]) {
      csv.push(
        [
          boardsMode() ? mapId(i) : 0,
          notation(boardsMode() ? rule : i),
          labels[kinds[i]],
          times[i],
          seed
        ].join(',')
      )
    }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([csv.join('\n')], { type: 'text/csv' }))
  a.download = 'life-page-' + page + '.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

// A lightweight first look before a visitor requests the full sweep.
// Each 8x8 square previews its center rule. No background worker pool.
if (kernel && !location.hash && seeded.length <= 32) {
  previewMap = true
  const w = new WebAssembly.Instance(kernel).exports
  new Uint32Array(w.memory.buffer, w.input(), seeded.length).set(seeded)
  for (let y = 4; y < 512; y += 8)
    for (let x = 4; x < 512; x += 8) {
      const result = w.classify(seeded.length, y * 512 + x, +$('limit').value)
      kinds[y * 512 + x] = result & 7
      times[y * 512 + x] = result >>> 3
      ctx.fillStyle = colors[result & 7]
      ctx.fillRect(x - 4, y - 4, 8, 8)
    }
  $('status').value = 'Preview · 4,096 rules'
}

// LIFE v1: square size and rule, then little-endian bytes per starting row.
function packBoard() {
  const n = initial.length,
    stride = Math.ceil(n / 8)
  const bytes = new Uint8Array(11 + n * stride),
    view = new DataView(bytes.buffer)
  bytes.set([76, 73, 70, 69, 1])
  view.setUint16(5, n)
  view.setUint32(7, rule)
  let i = 11
  for (const value of initial) {
    let row = BigInt(value)
    for (let x = 0; x < stride; x++) {
      bytes[i++] = Number(row & 255n)
      row >>= 8n
    }
  }
  return bytes
}
function unpackBoard(buffer) {
  if (buffer.byteLength < 11) return false
  const view = new DataView(buffer),
    n = view.getUint16(5),
    r = view.getUint32(7),
    stride = Math.ceil(n / 8)
  if (
    view.getUint32(0) !== 0x4c494645 ||
    view.getUint8(4) !== 1 ||
    n < 4 ||
    n > 2048 ||
    r > 262143 ||
    buffer.byteLength !== 11 + n * stride
  )
    return false
  const grid = blank(n)
  for (let y = 0; y < n; y++) {
    let row = 0n
    for (let x = stride - 1; x >= 0; x--)
      row = (row << 8n) | BigInt(view.getUint8(11 + y * stride + x))
    if (row >> BigInt(n)) return false
    grid[y] = n > 32 ? row : Number(row)
  }
  $('size').value = n
  rule = r
  configure(grid)
  return true
}
$('saveBoard').onclick = () => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([packBoard()], { type: 'application/octet-stream' }))
  a.download = 'life-' + initial.length + '.board'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
$('loadBoard').onclick = () => $('boardFile').click()
$('boardFile').onchange = async (e) => {
  const file = e.target.files[0]
  if (!file) return
  e.target.value = ''
  $('fileStatus').value =
    file.size <= 524299 && unpackBoard(await file.arrayBuffer()) ? 'Loaded' : 'Invalid board file'
}
