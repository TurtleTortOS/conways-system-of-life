// Canonical B3/S23 patterns; sources: LifeWiki pattern pages and RLE files.
// Gosper glider gun: https://conwaylife.com/wiki/Gosper_glider_gun
// Thunderbird: https://conwaylife.com/wiki/Thunderbird
// Die hard: https://conwaylife.com/wiki/Die_hard
// RLE: https://conwaylife.com/patterns/gosperglidergun.rle
// RLE: https://conwaylife.com/patterns/thunderbird.rle
// RLE: https://conwaylife.com/patterns/diehard.rle
// Pattern data checked against the source RLE and independent sparse-grid simulation.
const lifeGuns = [
  {
    name: 'Gosper glider gun',
    rows: [
      '........................O...........',
      '......................O.O...........',
      '............OO......OO............OO',
      '...........O...O....OO............OO',
      'OO........O.....O...OO..............',
      'OO........O...O.OO....O.O...........',
      '..........O.....O.......O...........',
      '...........O...O....................',
      '............OO......................'
    ],
    min: 64,
    description: 'Period-30 glider gun; emits one glider every 30 generations.'
  },
  {
    name: 'Thunderbird',
    rows: ['OOO', '...', '.O.', '.O.', '.O.'],
    min: 64,
    description: 'Six-cell methuselah that settles into a period-2 pattern after 243 generations.'
  },
  {
    name: 'Die hard',
    rows: ['......O.', 'OO......', '.O...OOO'],
    min: 16,
    description: 'Seven-cell diehard that vanishes completely after 130 generations.'
  }
]
