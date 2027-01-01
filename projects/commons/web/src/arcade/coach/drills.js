const well = (rows, row = '#########.') => Array(rows).fill(row);

/**
 * Boards run from the top row down. Each was checked with the engine: every piece of its queue
 * has a legal best move, `topic` is the main reason it gives against some first move, and the
 * live search and the deeper review each accept the other's best first move.
 */
export const DRILLS = [
  {id: 'flat', rank: 'DC', title: 'Keep it flat', goal: 'Fill the dips without burying a hole.',
    topic: 'holes', board: ['##........', '####..####'], queue: 'OISTZJL'},
  {id: 'well', rank: 'DC', title: 'Clean well', goal: 'Leave column 10 open until the I arrives.',
    topic: 'quad', board: ['####.####.', ...well(3)], queue: 'TIOLJSZ'},
  {id: 'downstack', rank: 'BA', title: 'Clean downstack', goal: 'Clear the rows over the buried holes.',
    topic: 'holes', board: ['###.......', '####..####', '##.#######', '#########.'], queue: 'JSOZTLI'},
  {id: 'uncover', rank: 'BA', title: 'Open the garbage hole', goal: 'Dig to the gap in the garbage and keep it open.',
    topic: 'garbage_access', board: ['......##..', '..########', '#.########', ...well(2, '####.#####')],
    queue: 'LSIOJTZ', garbage_rows: 2},
  {id: 'tslot', rank: 'S', title: 'Build a T slot', goal: 'Shape the overhang, then spin the T in.',
    topic: 't_slot', board: ['##......##', '####.#####'], queue: 'ZTLIJOS'},
  {id: 'b2b', rank: 'S', title: 'Keep back-to-back', goal: 'Clear four rows or a T-Spin at a time.',
    topic: 'back_to_back', board: ['#######...', ...well(4)], queue: 'JIZTLOS', b2b: 1},
  {id: 'defend', rank: 'SSU', title: 'Survive the attack', goal: 'Six rows are about to rise. Stay under the top.',
    topic: 'height', board: [...well(4, '#####..###'), ...well(9)], queue: 'OITLJSZ',
    garbage: [{lines: 6, grace_ms: 0, hole_hint: 3}]},
  {id: 'cheese', rank: 'SSU', title: 'Dig the cheese', goal: 'Every garbage hole moves. Take the quickest way down.',
    topic: 'garbage_access', queue: 'TJSLIZO', garbage_rows: 8,
    board: ['##......##', '###.######', '#######.##', '#.########', '#####.####', '##.#######', '########.#', '####.#####', '######.###']},

  {id: 'half-turn', rules: 'league', rank: 'DC', title: '180° turn', goal: 'Drop the J into the gap, then turn it 180° under the edge.',
    topic: 'half_turn', board: ['##.....###', '###.######', '##..######'], queue: 'JOLSIZT'},
  {id: 'timing', rules: 'league', rank: 'BA', title: 'Hold back garbage', goal: 'Five rows have arrived. They rise when a piece locks without a clear.',
    topic: 'garbage_timing', board: ['###....###', '####...###', ...well(10, '###.######')], queue: 'LOISZTJ',
    garbage_rows: 10, garbage: [{lines: 5, grace_ms: 0, hole_hint: 7}, {lines: 3, grace_ms: 900, hole_hint: 5}]},
  {id: 'surge', rules: 'league', rank: 'S', title: 'B2B Surge', goal: 'Five Quads or spins in a row stored a Surge. Break the chain to send it.',
    topic: 'surge', board: ['###....###', ...well(2, '#######.##')], queue: 'IOSZTLJ', b2b: 5,
    garbage: [{lines: 2, grace_ms: 900, hole_hint: 0}]},
  {id: 'all-mini', rules: 'league', rank: 'S', title: 'All-Mini+', goal: 'Turn the S last so that it cannot move. That keeps back-to-back.',
    topic: 'all_mini', board: ['.........#', '####..####', '###..#####'], queue: 'SOIZTLJ', b2b: 2},
  {id: 'opener', rules: 'league', rank: 'SSU', title: 'Opener cancel', goal: 'Eight rows are waiting. Until your 14th piece an attack can cancel double.',
    topic: 'opener', board: ['######....', ...well(4)], queue: 'IOTLJSZ', pieces_placed: 4,
    garbage: [{lines: 8, grace_ms: 0, hole_hint: 4}]},
  {id: 'pressure', rules: 'league', rank: 'SSU', title: 'Hold under pressure',
    goal: 'Eleven rows are coming, eight at a lock. Clear to hold them back and open the Quad.',
    topic: 'garbage_timing', board: ['###....###', '####...###', ...well(4, '###.######')], queue: 'LOISZTJ',
    garbage_rows: 4, garbage: [{lines: 6, grace_ms: 0, hole_hint: 9}, {lines: 4, grace_ms: 334, hole_hint: 4}, {lines: 1, grace_ms: 900, hole_hint: 1}]},
];
export const rulesOf = drill => drill.rules ?? 'friends';

export function startPosition({board, queue, rules, garbage_rows = 0, garbage = [], b2b = 0, pieces_placed = 14}) {
  const [active, ...rest] = queue;
  return {...(rules === 'league' ? {ruleset: 'tetrio_league', ruleset_version: 2, pieces_placed, lines_sent: 0} : {ruleset: 'tetris_friends'}),
    board, active, hold: null, hold_available: true, queue: rest, combo: -1, b2b, garbage_rows, garbage};
}
