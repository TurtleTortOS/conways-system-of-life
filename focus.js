const focusMap = $('focus'),
  stage = $('stage')
let navigatorMap, metaSession, mapSource
const homes = new Map()
const workerCount = $('workerCount')
for (let i = 1; i <= 32; i++) workerCount.add(new Option(i, i))
workerCount.onchange = () => {
  $('workerWarning').hidden = +workerCount.value <= 1
  metaSession?.workerHint()
}
$('threads').oninput = () => ($('threadWarning').hidden = +$('threads').value <= 1)
$('restartWorkers').onclick = () => {
  $('cpuInfo').hidePopover()
  metaSession.restart()
}
function dock(target, ids) {
  for (const id of ids) {
    const el = $(id),
      anchor = document.createComment(id)
    el.before(anchor)
    homes.set(el, anchor)
    target.append(el)
  }
}
function tool(name) {
  stage.dataset.tool = name
  $('pen').setAttribute('aria-pressed', name === 'draw')
  $('move').setAttribute('aria-pressed', name === 'pan')
}
function refreshMap() {
  $('mapTitle').textContent = 'Simulator · ' + rows.length + ' × ' + rows.length
  navigatorMap?.fit()
}
function openMap(source, side) {
  if (focusMap.open) return
  mapSource = source
  $('mapOTCA').hidden = !!side
  $('mapOTCA').textContent = source ? 'Edit OTCA' : 'Load OTCA'
  $('simMap').hidden = !source
  const large = !!(source || side)
  focusMap.toggleAttribute('data-meta', large)
  focusMap.toggleAttribute('data-direct', !!side)
  $('microClear').hidden = !large
  $('tileTools').hidden = !source
  $('exitMap').textContent = large ? 'Return to board' : 'Exit map'
  tool('pan')
  $('settings').hidden = matchMedia('(max-width:760px)').matches
  if (large) {
    pause()
    const n = side || source.length * 2048
    $('mapTitle').textContent =
      (side ? 'Simulator · ' : 'OTCA · ') +
      n.toLocaleString() +
      ' × ' +
      n.toLocaleString() +
      ' · ' +
      notation(rule)
    if (source) {
      dock($('settings'), ['notation', 'rules'])
      $('tileCode').value = encode(source)
      $('tileSize').value = source.length + ' × ' + source.length + ' · ' + notation(rule)
    }
    metaSession = startMeta(source, n)
    metaSession.workerHint()
  } else {
    dock(stage, ['board'])
    dock($('focusFoot'), ['transport'])
    dock($('settings'), [
      'setup',
      'notation',
      'rules',
      'effects',
      'stats',
      'historyPlot',
      'parallel',
      'backend',
      'seedTools',
      'storage',
      'credit'
    ])
    refreshMap()
  }
  dock($('focusTop'), ['cpuReadout'])
  dock($('focusFoot'), ['tempo'])
  focusMap.showModal()
  navigatorMap = mapNavigation(stage, large ? $('surface') : board, (position) => {
    $('magnification').value =
      (position.size / Math.min(stage.clientWidth, stage.clientHeight)).toFixed(1) + '×'
    metaSession?.view({ ...position, width: stage.clientWidth, height: stage.clientHeight })
  })
  observer.observe(stage)
}
const observer = new ResizeObserver(() => navigatorMap?.resize())
function exitMap() {
  if (mapSource) {
    choices.forEach((box, i) => (box.checked = !!(rule & (1 << i))))
    $('notation').textContent = notation(rule)
  }
  mapSource = null
  observer.disconnect()
  navigatorMap?.destroy()
  navigatorMap = null
  metaSession?.close()
  metaSession = null
  if (homes.size) {
    for (const [el, anchor] of homes) anchor.replaceWith(el)
    homes.clear()
    if (!focusMap.hasAttribute('data-meta')) {
      board.style.cssText = ''
      $('boardZoom').onchange()
    }
  }
  focusMap.close()
}
$('expand').onclick = () => openMap()
$('exitMap').onclick = exitMap
focusMap.oncancel = (e) => {
  e.preventDefault()
  exitMap()
}
$('pen').onclick = () => tool('draw')
$('move').onclick = () => tool('pan')
$('showTools').onclick = () => ($('settings').hidden = !$('settings').hidden)
$('zoomIn').onclick = () => navigatorMap.zoom(2)
$('zoomOut').onclick = () => navigatorMap.zoom(0.5)
$('fit').onclick = () => navigatorMap.fit()
$('copyTiles').onclick = () => copy('copyTiles', $('tileCode').value)
$('shareTiles').onclick = () =>
  copy(
    'shareTiles',
    location.href.split('#')[0] +
      '#' +
      $('tileCode').value +
      '/' +
      rule +
      '/' +
      $('limit').value +
      '/otca'
  )
$('simMap').onclick = () => {
  exitMap()
  openMap()
}

// At most one frame is in flight. Coalesce pan events while a worker is busy.
function startMeta(source, n, cellRule = source ? 6152 : rule) {
  let useGpu = typeof gpuEnabled === 'function' && gpuEnabled() && typeof gpuRun === 'function'
  const url = URL.createObjectURL(
    new Blob(
      [
        tilePeriod.toString(),
        '\n',
        rasterBoard.toString(),
        '\n',
        metaTile.toString(),
        '\n',
        placeTiles.toString(),
        '\n',
        ...(useGpu ? [gpuRaster.toString(), '\n', gpuRun.toString(), '\n'] : []),
        '(',
        metaWorker.toString(),
        ')()'
      ],
      { type: 'text/javascript' }
    )
  )
  let period = source ? tilePeriod(source).length * 2048 : n
  const parallel = n >= 8192 && period === n
  const automatic = parallel
    ? Math.max(1, Math.min(24, Math.floor(cores * (n >= 32768 ? 0.75 : 0.5)), Math.floor(n / 1024)))
    : 1
  const selected = () => (period < n ? 1 : +workerCount.value || automatic)
  const count = useGpu ? 1 : selected()
  const worker = count > 1 ? stripePool(url, n, count) : new Worker(url)
  function showRule() {
    if (source) {
      choices.forEach((box, i) => (box.checked = !!(cellRule & (1 << i))))
      $('notation').textContent = notation(cellRule)
      $('mapTitle').textContent =
        'OTCA · ' + n.toLocaleString() + ' × ' + n.toLocaleString() + ' · ' + notation(cellRule)
    }
    const method = cellRule === 6152 ? (n % 128 ? 'mixed SIMD' : 'adaptive tiles') : 'packed rows'
    const repeat = period < n ? ' · Repeating ' + period.toLocaleString() + '²' : ''
    diagnostics(count, (useGpu ? 'WebGPU' : 'WASM ' + method) + repeat)
  }
  if (source) $('lifeRule').onclick = () => metaSession.changeRule(cellRule ^ 6152)
  showRule()
  URL.revokeObjectURL(url)
  const canvas = $('micro'),
    ctx = canvas.getContext('2d')
  canvas.width = canvas.height = 1
  const seed = ($('seed').checkValidity() && $('seed').value) || '42'
  let init = {
    kernel,
    n,
    source,
    rule,
    seed: seedState(seed),
    rle: source && [$('metaOff').textContent, $('metaOn').textContent],
    gpu: useGpu
  }
  let view,
    busy = false,
    running = false,
    dirty = false,
    reset = false,
    pending = 0,
    t = 0,
    target = 0,
    chunk = 1
  const gpuBatch = Math.min(128, Math.ceil(2 ** 34 / period ** 2))
  let lines = [],
    wake,
    last,
    credit,
    measure,
    failed = false,
    previousRate,
    probeGPU
  function play(on) {
    clearTimeout(wake)
    last = performance.now()
    credit = 0
    probeGPU = useGpu
    measure = rateCounter()
    meter()
    running = on
    $('microPlay').textContent = on ? 'Pause' : 'Start'
  }
  play(false)
  updateTotal(n, 0)
  $('microInfo').value = source ? 'Building tiles…' : 'Building board…'
  function send() {
    if (failed || busy || !view || !view.width || !view.height) return
    clearTimeout(wake)
    let steps = pending
    if (running) {
      const now = performance.now()
      // A single GPU transfer can exceed the frame budget. Sample a real
      // batch before estimating throughput or unlimited mode can stick at 1.
      if (useGpu && (target || rate === Infinity) && (probeGPU || previousRate !== rate)) {
        chunk = gpuBatch
        probeGPU = false
      }
      if (previousRate !== rate) {
        credit = 0
        previousRate = rate
      }
      credit =
        target || rate === Infinity
          ? chunk
          : Math.min(chunk + 1, credit + ((now - last) * rate) / 1000)
      last = now
      steps = Math.min(chunk, Math.floor(credit), target ? target - t : Infinity)
      credit -= steps
      if (!steps && !dirty && !reset && !lines.length) {
        wake = setTimeout(send, Math.min(100, ((1 - credit) * 1000) / rate))
        return
      }
    }
    if (!steps && !dirty && !reset && !lines.length) return
    busy = true
    dirty = false
    const start = performance.now()
    worker.onmessage = ({ data }) => {
      if (data.gpuError) {
        useGpu = false
        showRule()
        metaSession.workerHint()
        if (typeof gpuFallback === 'function') gpuFallback(data.gpuError)
        return
      }
      busy = false
      if (data.period !== period) {
        period = data.period
        showRule()
        metaSession.workerHint()
      }
      t = data.t
      updateTotal(n, t)
      if (running && steps) measure(data.checked, n * n * steps)
      if (steps) {
        const budget = (steps * 60) / (performance.now() - start)
        // Keep dense batches intact when the device can deliver a frame in ~60 ms.
        const aligned = count > 1 && budget >= 6 ? 12 * Math.round(budget / 12) : Math.floor(budget)
        // One memory-bound tick can be too slow to discover that a batch
        // of twelve fits the same frame budget. Try it on the dense path.
        const minimum =
          useGpu && (target || rate === Infinity) && budget >= steps / 3
            ? gpuBatch
            : data.dense && budget >= 0.75
              ? 12
              : 1
        chunk = Math.max(minimum, Math.min(128, chunk * 2, aligned))
      }
      // send() consumes dirty/reset/lines, so snapshot freshness before posting.
      const present = !dirty && !reset
      if (target && t >= target) {
        target = 0
        play(false)
      }
      send()
      if (present) {
        if (canvas.width !== data.width) canvas.width = data.width
        if (canvas.height !== data.height) canvas.height = data.height
        if (data.bitmap) ctx.drawImage(data.bitmap, 0, 0)
        else
          ctx.putImageData(
            new ImageData(new Uint8ClampedArray(data.pixels.buffer), data.width, data.height),
            0,
            0
          )
      }
      data.bitmap?.close()
      $('microInfo').value = !source
        ? 'Generation ' +
          t.toLocaleString() +
          ' · Reset seed ' +
          (seed.length > 16 ? seed.slice(0, 16) + '…' : seed)
        : t.toLocaleString() +
          (t === 1 ? ' tick · ' : ' ticks · ') +
          (t < 35328 ? 'Initializing' : 'Life generation ' + (Math.floor(t / 35328) - 1))
      if (data.period < n)
        $('microInfo').value += ' · Repeating ' + data.period.toLocaleString() + '²'
    }
    worker.postMessage({ ...init, view, steps, reset, lines, cellRule })
    lines = []
    init = null
    pending = 0
    reset = false
  }
  worker.onerror = () => {
    diagnostics(0, 'Worker failed')
    failed = true
    play(false)
    $('microInfo').value = 'Cannot run this board. Try a smaller size or free browser memory.'
  }
  $('microPlay').onclick = () => {
    target = 0
    play(!running)
    send()
  }
  $('microStep').onclick = () => {
    target = 0
    play(false)
    pending++
    send()
  }
  function restore(kind) {
    target = pending = 0
    play(false)
    lines = []
    reset = kind
    send()
  }
  $('microReset').onclick = () => restore('reset')
  $('microClear').onclick = () => restore('clear')
  const surface = $('surface')
  let point
  function paint(e) {
    const rect = surface.getBoundingClientRect()
    const cell = (d) => Math.max(0, Math.min(n - 1, Math.floor((d * n) / rect.width)))
    const next = [cell(e.clientX - rect.left), cell(e.clientY - rect.top)]
    lines.push([...(point || next), ...next, !point])
    point = next
    send()
  }
  surface.onpointerdown = (e) => {
    if (stage.dataset.tool !== 'draw' || e.button !== 0) return
    surface.setPointerCapture(e.pointerId)
    point = null
    paint(e)
  }
  surface.onpointermove = (e) => {
    if (surface.hasPointerCapture(e.pointerId)) paint(e)
  }
  $('cycle').onclick = () => {
    target = Math.max(2, Math.floor(t / 35328) + 1) * 35328
    play(true)
    send()
  }
  return {
    changeRule(bit) {
      cellRule ^= bit
      showRule()
      dirty = true
      send()
    },
    workerHint() {
      const changed = !useGpu && count !== selected()
      $('restartWorkers').hidden = !changed
      $('workerHint').textContent = useGpu
        ? 'WebGPU runs on a single worker. Switch to CPU to use multiple workers.'
        : period < n
          ? 'Repeating boards use one worker to simulate a single tile.'
          : changed
            ? 'Restarting discards progress and edits. The new count also applies on the next load.'
            : 'Auto selects ' + automatic + ' for this board.'
    },
    restart() {
      this.close()
      metaSession = startMeta(source, n, cellRule)
      metaSession.workerHint()
      metaSession.view(view)
    },
    view(v) {
      view = v
      dirty = true
      send()
    },
    close() {
      clearTimeout(wake)
      $('restartWorkers').hidden = true
      $('workerHint').textContent = 'Applies when you load OTCA or open a board above 2,048.'
      worker.terminate()
      diagnostics()
      updateTotal(rows.length, generation)
      meter()
      $('lifeRule').onclick = null
      surface.onpointerdown = surface.onpointermove = null
      for (const id of ['microPlay', 'microStep', 'microReset', 'microClear', 'cycle'])
        $(id).onclick = null
    }
  }
}

const startView = location.hash.split('/')[3]
if (startView === 'map') openMap()
if (startView === 'otca' && kernel && rows.length <= 32) openMap(rows.slice())

// Edit a separate small board. Only the chosen ON/OFF masks go to the worker.
{
  const dialog = $('tileEditor'),
    grid = $('tileGrid'),
    side = $('tileSide')
  let tiles, brush
  for (let n = 4; n <= 32; n++) side.add(new Option(n + ' × ' + n, n))
  function summary() {
    $('tileSummary').value =
      grid.querySelectorAll('[aria-pressed=true]').length +
      ' ON · ' +
      (tiles.length * 2048).toLocaleString() +
      '²'
  }
  function populate(source) {
    const n = +side.value
    $('tileWarning').hidden = n <= 8
    $('tileWarning').textContent =
      'Up to ' + n * n + ' MiB for board buffers. Lower-end devices may struggle above 8 × 8.'
    tiles = Uint32Array.from({ length: n }, (_, y) => source[y] & (0xffffffff >>> (32 - n)))
    grid.style.gridTemplateColumns = 'repeat(' + n + ',1fr)'
    grid.replaceChildren()
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const button = document.createElement('button')
        button.setAttribute('aria-label', 'Row ' + (y + 1) + ', column ' + (x + 1))
        button.setAttribute('aria-pressed', !!(tiles[y] & (1 << x)))
        // Pointer presses already paint on contact. Keep click for keyboard activation.
        button.onclick = (e) => {
          if (!e.detail) set(x, y, !(tiles[y] & (1 << x)))
        }
        grid.append(button)
      }
    summary()
  }
  function set(x, y, on) {
    if (on) tiles[y] |= 1 << x
    else tiles[y] &= ~(1 << x)
    grid.children[y * tiles.length + x].setAttribute('aria-pressed', on)
    summary()
  }
  function paintTile(e) {
    const rect = grid.getBoundingClientRect()
    const index = (v) => Math.max(0, Math.min(tiles.length - 1, Math.floor(v * tiles.length)))
    const x = index((e.clientX - rect.left) / rect.width),
      y = index((e.clientY - rect.top) / rect.height)
    if (e.type === 'pointerdown') brush = { x, y, on: !(tiles[y] & (1 << x)) }
    const dx = x - brush.x,
      dy = y - brush.y,
      steps = Math.max(1, Math.abs(dx), Math.abs(dy))
    for (let i = 1; i <= steps; i++)
      set(brush.x + Math.round((dx * i) / steps), brush.y + Math.round((dy * i) / steps), brush.on)
    brush.x = x
    brush.y = y
  }
  grid.onpointerdown = (e) => {
    if (!e.isPrimary || e.button !== 0) return
    grid.setPointerCapture(e.pointerId)
    paintTile(e)
  }
  grid.onpointermove = (e) => {
    if (brush && grid.hasPointerCapture(e.pointerId)) paintTile(e)
  }
  grid.onlostpointercapture = () => {
    brush = null
  }
  $('useBoard').onclick = () => {
    side.value = rows.length
    populate(rows)
  }
  $('mapOTCA').onclick = () => {
    $('useBoard').disabled = rows.length > 32
    $('useBoard').textContent =
      rows.length > 32 ? 'Import up to 32 × 32' : 'Use current ' + rows.length + ' × ' + rows.length
    side.value = mapSource?.length || 8
    populate(mapSource || [0, 0, 8, 16, 28])
    dialog.showModal()
  }
  side.onchange = () => populate(tiles)
  $('blankTiles').onclick = () => populate([])
  $('cancelTiles').onclick = () => dialog.close()
  $('launchTiles').onclick = () => {
    dialog.close()
    if (focusMap.open) exitMap()
    openMap(tiles)
  }
}
