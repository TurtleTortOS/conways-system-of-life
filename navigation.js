function mapNavigation(view, canvas, onChange) {
  const MAX_SIZE = 524288
  const MIN_SIZE = 1
  const KEEP_VISIBLE = 64
  const listeners = []
  const pointers = new Map()
  const win =
    (view.ownerDocument && view.ownerDocument.defaultView) ||
    (typeof window !== 'undefined' ? window : view)
  let x = 0,
    y = 0,
    size = 0
  let drag = null,
    pinch = null

  function measure() {
    let width = view.clientWidth || 0
    let height = view.clientHeight || 0
    if ((!width || !height) && view.getBoundingClientRect) {
      const rect = view.getBoundingClientRect()
      if (!width) width = rect.width || 0
      if (!height) height = rect.height || 0
    }
    return { width: Math.max(0, width), height: Math.max(0, height) }
  }

  function localPoint(e) {
    const rect = view.getBoundingClientRect()
    return {
      x: e.clientX - rect.left - (view.clientLeft || 0),
      y: e.clientY - rect.top - (view.clientTop || 0)
    }
  }

  function clampSize(value) {
    if (!Number.isFinite(value)) value = value === Infinity ? MAX_SIZE : MIN_SIZE
    return Math.min(MAX_SIZE, Math.max(MIN_SIZE, value))
  }

  function clampAxis(value, side, extent) {
    if (extent <= 0) return value
    const keep = Math.min(KEEP_VISIBLE, side, extent)
    const min = keep - side
    const max = extent - keep
    return Math.min(max, Math.max(min, value))
  }

  function snapshot() {
    return { x, y, size }
  }

  function commit(nextX, nextY, nextSize) {
    const { width, height } = measure()
    const side = clampSize(nextSize)
    nextX = clampAxis(nextX, side, width)
    nextY = clampAxis(nextY, side, height)
    if (nextX === 0) nextX = 0
    if (nextY === 0) nextY = 0

    if (nextX === x && nextY === y && side === size) return snapshot()
    x = nextX
    y = nextY
    size = side
    canvas.style.position = 'absolute'
    canvas.style.left = x + 'px'
    canvas.style.top = y + 'px'
    canvas.style.width = size + 'px'
    canvas.style.height = size + 'px'
    if (onChange) onChange({ x, y, size })
    return snapshot()
  }

  function fit() {
    const { width, height } = measure()
    const span = Math.min(width, height)
    const side = clampSize(span > 0 ? span : MIN_SIZE)
    return commit(width ? (width - side) / 2 : 0, height ? (height - side) / 2 : 0, side)
  }

  function zoomAt(px, py, factor) {
    if (!Number.isFinite(factor) || factor <= 0 || size <= 0) return snapshot()
    const nextSize = clampSize(size * factor)
    if (nextSize === size) return snapshot()
    const anchorX = (px - x) / size
    const anchorY = (py - y) / size
    return commit(px - anchorX * nextSize, py - anchorY * nextSize, nextSize)
  }

  function zoom(factor) {
    const { width, height } = measure()
    return zoomAt(width / 2, height / 2, factor)
  }

  function resize() {
    return fit()
  }

  function onWheel(e) {
    e.preventDefault()
    e.stopPropagation()
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation()
    let delta = e.deltaY
    if (e.deltaMode === 1) delta *= 16
    else if (e.deltaMode === 2) delta *= Math.max(1, view.clientHeight || 1)
    if (!Number.isFinite(delta) || delta === 0) return
    const p = localPoint(e)
    zoomAt(p.x, p.y, Math.exp(-delta * 0.0015))
  }

  function block(e) {
    e.preventDefault()
    e.stopPropagation()
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation()
  }

  function capturePointer(id) {
    try {
      if (view.setPointerCapture) view.setPointerCapture(id)
    } catch (err) {}
  }

  function beginPinch() {
    const entries = [...pointers.entries()]
    if (entries.length < 2) {
      pinch = null
      return
    }
    const [idA, a] = entries[0]
    const [idB, b] = entries[1]
    const cx = (a.x + b.x) / 2
    const cy = (a.y + b.y) / 2
    pinch = {
      ids: [idA, idB],
      startDistance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      startSize: size,
      anchorX: size > 0 ? (cx - x) / size : 0,
      anchorY: size > 0 ? (cy - y) / size : 0
    }
    capturePointer(idA)
    capturePointer(idB)
  }

  function updatePinch() {
    if (!pinch) return
    const a = pointers.get(pinch.ids[0])
    const b = pointers.get(pinch.ids[1])
    if (!a || !b) return
    const distance = Math.hypot(b.x - a.x, b.y - a.y)
    const nextSize = clampSize(pinch.startSize * (distance / pinch.startDistance))
    const cx = (a.x + b.x) / 2
    const cy = (a.y + b.y) / 2
    commit(cx - pinch.anchorX * nextSize, cy - pinch.anchorY * nextSize, nextSize)
  }

  function startDrag(id, clientX, clientY) {
    const point = pointers.get(id)
    if (point) point.suppress = true
    drag = { id, startX: clientX, startY: clientY, originX: x, originY: y }
    capturePointer(id)
  }

  function endGestureState() {
    if (pinch) {
      pinch = null
      const entries = [...pointers.entries()]
      if (entries.length >= 2) {
        beginPinch()
        return
      }
      if (entries.length === 1 && view.dataset.tool === 'pan') {
        const [id, p] = entries[0]
        startDrag(id, p.clientX, p.clientY)
        return
      }
    }
    if (drag && !pointers.has(drag.id)) drag = null
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return
    if (pointers.has(e.pointerId)) return
    const p = localPoint(e)
    pointers.set(e.pointerId, {
      clientX: e.clientX,
      clientY: e.clientY,
      x: p.x,
      y: p.y,
      suppress: false
    })

    if (pointers.size >= 2) {
      block(e)
      for (const point of pointers.values()) point.suppress = true
      drag = null
      beginPinch()
      return
    }

    const panMode = view.dataset.tool === 'pan' && e.button === 0
    const middle = e.button === 1
    if (panMode || middle) {
      block(e)
      startDrag(e.pointerId, e.clientX, e.clientY)
    }
  }

  function onPointerMove(e) {
    const tracked = pointers.get(e.pointerId)
    if (!tracked) return
    const p = localPoint(e)
    tracked.clientX = e.clientX
    tracked.clientY = e.clientY
    tracked.x = p.x
    tracked.y = p.y

    if (pinch) {
      if (pinch.ids.includes(e.pointerId)) {
        block(e)
        updatePinch()
      }
      if (tracked.suppress) block(e)
      return
    }
    if (drag && drag.id === e.pointerId) {
      block(e)
      commit(drag.originX + e.clientX - drag.startX, drag.originY + e.clientY - drag.startY, size)
      return
    }
    if (tracked.suppress) block(e)
  }

  function onPointerUp(e) {
    const tracked = pointers.get(e.pointerId)
    if (!tracked) return
    const wasDrag = drag && drag.id === e.pointerId
    const wasPinch = pinch && pinch.ids.includes(e.pointerId)
    pointers.delete(e.pointerId)

    if (wasDrag || wasPinch) {
      block(e)
      if (wasDrag) drag = null
      if (wasPinch) endGestureState()
    } else {
      if (tracked.suppress) block(e)
      if (drag && !pointers.has(drag.id)) drag = null
    }
  }

  function clearPointers() {
    pointers.clear()
    drag = null
    pinch = null
  }

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options)
    listeners.push([target, type, handler, options])
  }

  canvas.style.position = 'absolute'
  const previousTouchAction = view.style.touchAction
  view.style.touchAction = 'none'

  listen(view, 'wheel', onWheel, { capture: true, passive: false })
  listen(view, 'pointerdown', onPointerDown, true)
  listen(win, 'pointermove', onPointerMove, true)
  listen(win, 'pointerup', onPointerUp, true)
  listen(win, 'pointercancel', onPointerUp, true)
  listen(win, 'blur', clearPointers, false)

  fit()

  function destroy() {
    for (const [target, type, handler, options] of listeners) {
      target.removeEventListener(
        type,
        handler,
        options && typeof options === 'object' ? !!options.capture : options
      )
    }
    listeners.length = 0
    for (const id of pointers.keys()) {
      try {
        if (view.releasePointerCapture) view.releasePointerCapture(id)
      } catch (err) {}
    }
    clearPointers()
    view.style.touchAction = previousTouchAction
  }

  return { fit, zoom, resize, destroy }
}

if (typeof module !== 'undefined' && module.exports) module.exports = mapNavigation
