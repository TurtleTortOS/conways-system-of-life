function tilePeriod(source) {
  const n = source.length
  if (n < 1 || n > 32) throw new RangeError('source must contain 1-32 rows')
  const full = 0xffffffff
  const mask = full >>> (32 - n)
  const rows = new Uint32Array(n)
  for (let y = 0; y < n; y++) rows[y] = source[y] & mask

  for (let p = 1; p <= n; p++) {
    if (n % p !== 0) continue
    let ok = true
    for (let y = 0; y < n && ok; y++) {
      if (rows[y] !== rows[y % p]) ok = false
    }
    for (let y = 0; y < p && ok; y++) {
      const row = rows[y]
      for (let x = p; x < n; x++) {
        if (((row >>> x) & 1) !== ((row >>> (x % p)) & 1)) {
          ok = false
          break
        }
      }
    }
    if (!ok) continue
    const tileMask = full >>> (32 - p)
    const tile = new Uint32Array(p)
    for (let y = 0; y < p; y++) tile[y] = rows[y] & tileMask
    return tile
  }
  return rows
}

if (typeof module !== 'undefined' && module.exports) module.exports = tilePeriod
