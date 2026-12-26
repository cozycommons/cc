export const quests = [
  {
    name: 'Neri',
    task: 'Bram, charge through the bricks to free my wheel.',
    clue: 'The first lantern glows! Its light points to Tavi in Red Canyon.',
    wall: 0,
    coat: 0x20678b,
  },
  {
    name: 'Tavi',
    task: 'Bram, breathe fire to thaw my map.',
    clue: 'Two lights! The map shows Lark’s lantern at Snow Pass.',
    wall: 0,
    coat: 0x008363,
  },
  {
    name: 'Lark',
    task: 'Lyra, cast your spell on the violet seal.',
    clue: 'Three lights! Pick apples for Orin at the river crossing.',
    wall: 2,
    coat: 0xc53632,
  },
  {
    name: 'Orin',
    task: 'Bram, break the bricks blocking my ferry.',
    clue: 'Four lights! My ferry carries you to Suri at the dunes.',
    wall: 1,
    coat: 0x117974,
  },
  {
    name: 'Suri',
    task: 'Lyra, lift the violet spell on my compass.',
    clue: 'Five lights! Follow the needle through the gold ring to your village.',
    wall: 2,
    coat: 0x8544ad,
  },
];

export function village(world, shape, level, x, y, z) {
  const task = quests[level - 1];
  const at = (type, color, a, b, c, w, h, d) => shape(world, type, color, x + a, y + b, z + c, w, h, d);
  if (level === 5) {
    x -= 2.7;
    z -= 2;
    at('box', 0xffdb99, 0, 1, 0, 3, 2, 2);
    at('cone', 0xb03423, 0, 2.6, 0, 4.3, 1.6, 3.3);
    at('box', 0x563827, 0, 0.64, 1.01, 0.68, 1.28, 0.12);
    for (const s of [-1, 1]) at('box', 0xffe176, s * 0.92, 1.2, 1.03, 0.63, 0.74, 0.1);
  }
  if (level === 5) {
    x += 2.7;
    z += 2;
  }
  at('round', task.coat, 0, 1, 0, 0.64, 0.77, 0.49);
  at('ball', level === 2 ? 0x995c39 : 0xdd9d75, 0, 1.7, 0, 0.67, 0.7, 0.64);
  at('cone', 0xd39a44, 0, 2.1, 0, 1.13, 0.48, 1.13);
  at('round', 0xd84735, 0, 1.35, 0, 0.66, 0.15, 0.5);
  for (const s of [-1, 1]) {
    at('ball', 0x201c22, s * 0.127, 1.74, 0.288, 0.07, 0.086, 0.055);
    at('round', 0x42312b, s * 0.155, 0.35, 0, 0.235, 0.7, 0.26);
    at('round', task.coat, s * 0.414, s > 0 ? 1.47 : 1, 0, 0.19, 0.63, 0.2).rotation.z = -0.48;
  }
  at('box', 0x462812, 0.65, 1.55, 0.19, 0.09, 1.87, 0.09);
  at('ball', 0xffce52, 0.65, 2.52, 0.19, 0.54, 0.72, 0.54);
  at('cone', 0x633620, 0.65, 2.95, 0.19, 0.66, 0.35, 0.66);
}

export function finalLantern(world, shape) {
  world.clear();
  shape(world, 'round', 0x6e8341, 0, -0.3, 0, 28, 0.6, 28);
  shape(world, 'round', 0x8c6940, 0, -0.12, 0, 6, 0.28, 8);
  const bars = [];
  for (let i = -5; i <= 5; i++) {
    if (i === -2 || i === 2) continue;
    bars.push(shape(world, 'box', 0x344357, i * 0.55, 2, -3.65, 0.087, 4, 0.13));
  }
  for (const side of [-1, 1]) {
    for (let i = -5; i <= 5; i++) shape(world, 'box', 0x28394b, side * 2.83, 2, i * 0.72, 0.145, 4, 0.145);
    shape(world, 'box', 0x394b59, side * 2.83, 4, 0, 0.21, 0.23, 7.5);
    shape(world, 'box', 0x394b59, 0, 4, side * 3.65, 5.94, 0.23, 0.23);
  }
  for (const y of [0.18, 3.78]) bars.push(shape(world, 'box', 0x3c4956, 0, y, -3.65, 5.77, 0.24, 0.18));
  shape(world, 'box', 0x5e4029, 0, 1.25, -3.2, 0.09, 2.5, 0.1);
  shape(world, 'ball', 0xffc94f, 0, 2.58, -3.2, 0.58, 0.75, 0.58);
  shape(world, 'cone', 0x462714, 0, 3.02, -3.2, 0.8, 0.4, 0.8);
  return bars.map((mesh) => ({ mesh, y: mesh.position.y }));
}

const exchanges = [
  [
    'Are you two lost? I’m Neri. I mend the carts that bring apples down from the valley.',
    'Bram',
    'I carried a calf across the flooded river. By the time I turned back, my herd was gone.',
    'Lyra',
    'We’re looking for the orchard by the old bell. Can you point us home?',
    'Cross the logs and bear right. My cart wheel is behind the first wall. Its lantern will show you the canyon.',
  ],
  [
    'Neri sent you! Come rest in the shade. I used to draw maps for the orchard growers.',
    'Lyra',
    'I followed a falling star over the ridge and lost the path. Is the orchard on your map?',
    'Bram',
    'I can warm the ice without burning the paper. Which way?',
    'Keep left across the sand. Jump out if you sink. My map is frozen into the first wall.',
  ],
  [
    'You found Snow Pass! I’m Lark. I light the way for the ferry at dusk.',
    'Bram',
    'The river leads home! Does the ferry still run?',
    'Lyra',
    'I can light the beacon if you show me the seal.',
    'Brake early on the ice. The violet seal is the third wall. Bring some apples for the ferryman beyond the ring.',
  ],
  [
    'Apples from the pass! My crew will love these. I’d give you a lift, but the landing is blocked.',
    'Bram',
    'I hear the old orchard bell across the water. How can we help?',
    'Lyra',
    'I’ll guide you over the logs, Bram. You clear the landing.',
    'Follow the logs to the ice, then return to the middle for the second wall. Beyond it, dash and jump from the gold stripes.',
  ],
  [
    'I’m Suri. Neri and Lark went ahead to light the way for you. My compass points to your orchard.',
    'Lyra',
    'I can smell the apple blossoms! Is the bell just past those dunes?',
    'Bram',
    'One more lantern, Lyra. We’ll walk the last stretch together.',
    'Jump out of the sand and head left to the third wall. Free my compass there, then follow the gold ring home.',
  ],
];

export function conversation(level, complete) {
  const { name, task, clue } = quests[level - 1];
  const [greeting, first, reply, second, answer, directions] = exchanges[level - 1];
  return complete
    ? [
        [name, clue],
        [second, level === 5 ? 'Together, all the way to the door.' : 'We’ll follow the light. Stay safe.'],
      ]
    : [
        [name, greeting],
        [first, reply],
        [second, answer, directions],
        [name, directions + ' ' + task],
      ];
}

// Older previews had ten lantern levels or extra hunts after the maze and alpine trail.
export function resumeStage(saved) {
  if (!saved) return 1;
  if (!saved.chapterSize && saved.level > 5)
    return saved.level <= 10 ? 5 : saved.level === 11 ? 6 : Math.min(10, saved.level - 5);
  if (saved.hunt && saved.level !== 3) return Math.min(10, saved.level + 1);
  return saved.level;
}
