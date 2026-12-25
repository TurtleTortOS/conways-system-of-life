let useGPU = false
function gpuEnabled() {
  return useGPU
}
function selectEngine(gpu, message = '') {
  useGPU = gpu
  $('cpuMode').setAttribute('aria-pressed', !gpu)
  $('gpuMode').setAttribute('aria-pressed', gpu)
  $('gpuNote').value = message
}
function gpuFallback(error) {
  selectEngine(false, 'Using CPU · ' + String(error))
}
function switchEngine(gpu) {
  if (gpu === useGPU) return
  if (gpu && !isSecureContext)
    return gpuFallback(
      'WebGPU unavailable · window.isSecureContext is false. Open this page on HTTPS or localhost.'
    )
  if (gpu && !navigator.gpu)
    return gpuFallback(
      'WebGPU unavailable · navigator.gpu is undefined in this secure context. This browser has not exposed WebGPU.'
    )
  if (
    metaSession &&
    !confirm('Switching engines restarts this map from its seed. Lose current progress and edits?')
  )
    return
  pause()
  selectEngine(gpu)
  if (metaSession) metaSession.restart()
  else updateLarge()
}
document.getElementById('cpuMode').onclick = () => switchEngine(false)
document.getElementById('gpuMode').onclick = () => switchEngine(true)
