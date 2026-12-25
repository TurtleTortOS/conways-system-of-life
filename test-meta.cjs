// Full 70,656-tick regression is optional: node test-meta.cjs --full
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { metaTile, placeTiles } = require('./meta.js')
const html = fs.readFileSync(__dirname + '/index.html', 'utf8')
const tiles = ['Off', 'On'].map((name) =>
  metaTile(html.split('id="meta' + name + '">')[1].split('</script>')[0], 6152)
)
const w = new WebAssembly.Instance(
  new WebAssembly.Module(Buffer.from(html.match(/const sweepBytes = "([^"]+)"/)[1], 'base64'))
).exports
const n = 8192,
  bytes = (n * n) / 8,
  start = w.memory.grow((2 * bytes) / 65536) * 65536
const plane = new Uint32Array(w.memory.buffer, start, bytes / 4)
function readTiles() {
  const rows = [0, 0, 0, 0]
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++) {
      let active = 0
      for (let j = 300; j < 1748; j++)
        for (let i = 10; i < 54; i++) {
          if (plane[(y * 2048 + j) * 256 + 64 * x + i]) active++
        }
      if (active > 100) rows[y] |= 1 << x
    }
  return rows
}
placeTiles(plane, tiles, [0, 7, 0, 0])
assert.deepEqual(readTiles(), [0, 7, 0, 0])
if (process.argv.includes('--full')) {
  function cycle() {
    for (let i = 0; i < 35328; i++)
      w.sparseStep(n, start + (i % 2) * bytes, start + ((i + 1) % 2) * bytes)
  }
  cycle()
  assert.deepEqual(readTiles(), [0, 7, 0, 0])
  cycle()
  assert.deepEqual(readTiles(), [2, 2, 2, 0])
  console.log('Nested blinker rotated after 70,656 ticks')
}
