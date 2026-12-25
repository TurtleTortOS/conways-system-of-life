{
  const patterns = [...lifePatterns, ...lifeGuns].filter(
    (p) => !Array.from($('pattern').options).some((o) => o.text === p.name)
  )
  const menu = $('pattern'),
    original = menu.onchange
  const group = document.createElement('optgroup')
  group.label = 'Life library'
  patterns.forEach(({ name, description }, i) => {
    const option = new Option(name, 'life-' + i)
    option.title = description
    group.append(option)
  })
  menu.append(group)
  menu.onchange = () => {
    $('patternNote').value = ''
    if (!menu.value.startsWith('life-')) return original()
    const pattern = patterns[Number(menu.value.slice(5))]
    const n = Math.max(rows.length, pattern.min)
    const grid = blank(n)
    const left = Math.floor((n - Math.max(...pattern.rows.map((row) => row.length))) / 2)
    const top = Math.floor((n - pattern.rows.length) / 2)
    pattern.rows.forEach((row, y) => {
      for (let x = 0; x < row.length; x++)
        if (row[x] === 'O') grid[y + top] |= n > 32 ? 1n << BigInt(x + left) : 1 << (x + left)
    })
    menu.selectedIndex = 0
    $('size').value = n
    rule = 6152
    configure(grid)
    $('patternNote').value = pattern.name + ' · ' + pattern.description
  }
}
