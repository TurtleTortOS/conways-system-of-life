// Canonical B3/S23 patterns; sources: LifeWiki pattern pages.
// Glider: https://conwaylife.com/wiki/Glider
// Lightweight spaceship: https://conwaylife.com/wiki/LWSS
// Toad: https://conwaylife.com/wiki/Toad
// Pulsar: https://conwaylife.com/wiki/Pulsar
// Pentadecathlon: https://conwaylife.com/wiki/Pentadecathlon
// Periods and translations were checked with an independent sparse-grid simulation.
const lifePatterns = [
  {
    name: 'Glider',
    rows: ['.O.', '..O', 'OOO'],
    min: 16,
    description: 'Period-4 diagonal spaceship; moves one cell down-right every four generations.'
  },
  {
    name: 'Lightweight spaceship (LWSS)',
    rows: ['.O..O', 'O....', 'O...O', 'OOOO.'],
    min: 24,
    description: 'Period-4 orthogonal spaceship; moves two cells left every four generations.'
  },
  {
    name: 'Toad',
    rows: ['.OOO', 'OOO.'],
    min: 16,
    description: 'Compact six-cell period-2 oscillator.'
  },
  {
    name: 'Pulsar',
    rows: [
      '..OOO...OOO..',
      '.............',
      'O....O.O....O',
      'O....O.O....O',
      'O....O.O....O',
      '..OOO...OOO..',
      '.............',
      '..OOO...OOO..',
      'O....O.O....O',
      'O....O.O....O',
      'O....O.O....O',
      '.............',
      '..OOO...OOO..'
    ],
    min: 32,
    description: 'Forty-eight-cell period-3 oscillator with a 13x13 initial bounding box.'
  },
  {
    name: 'Pentadecathlon',
    rows: ['..O....O..', 'OO.OOOO.OO', '..O....O..'],
    min: 32,
    description: 'Twelve-cell period-15 oscillator with a long, varied cycle.'
  }
]
