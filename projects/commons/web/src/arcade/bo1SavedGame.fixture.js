// Bit offsets measured from saves the game wrote, kept apart from progress.mjs so a wrong offset there fails a test.
const OFFSETS = {
  'class1.body': [5708, 8], 'class1.equipment': [5724, 8], 'class1.primary': [5756, 8], 'class1.top': [5788, 8],
  'class1.camo': [5804, 8], 'class1.lens': [5828, 8], 'class1.reticle': [5836, 8], 'class1.tag': [5852, 8], 'class1.face': [5740, 8],
  'mp5k.camo3': [304201, 1], 'mp5k.lens3': [304217, 1], 'mp5k.reticle26': [304246, 1], 'mp5k.tag': [304260, 1], 'face11.owned': [149043, 1],
  points: [288072, 32], spent: [288328, 32], prestige: [296360, 32], xp: [296424, 32],
  streak1: [7117, 8], streak2: [7125, 8], streak3: [7133, 8],
  'item29.owned': [89995, 1], 'weapon29.attachment4': [306168, 1], anyElbit: [297517, 1],
  kills: [290824, 32], deaths: [288360, 32], wins: [297384, 32], losses: [292264, 32], ties: [296872, 32],
  score: [296584, 32], completed: [292520, 32], matchHeadshots: [416, 16], matchBonus: [448, 16], nemesisKilledYou: [480, 16], nemesisKills: [496, 16],
  firstBloods: [293320, 32], headshotMedals: [293448, 32], sharedMedals: [293896, 32], sharedAmmo: [293960, 32],
  mp5kKillsTier: [80972, 5], mp5kKillsToward: [80977, 16], mp5kHeadshotsToward: [80829, 16],
  lightweightFlag3: [171184, 1], lightweightPro: [171857, 1], lightweightKnife: [14088, 16], sprinted: [14152, 16], finished: [10200, 16], finishedTier: [8574, 5],
  careerKills: [290824, 32], careerKillsTier: [242837, 5], careerSeconds: [297032, 32],
  matchStreak: [288, 16], mp5kKills: [81014, 32], fragKills: [113222, 32],
};
const CLASS_FIELDS = [[0, 98], [8, 188], [40, 97], [112, 63], [248, 67], [256, 150], [264, 164], [272, 178]];
const GUNS = [[15, 1], [49, 3], [35, 1], [37, 53], [42, 4]];

function write(bytes, bit, width, value) {
  for (let i = 0; i < width; i += 1) {
    if (Math.floor(value / 2 ** i) % 2) bytes[(320 + bit + i) >> 3] |= 1 << ((320 + bit + i) & 7);
  }
}

export function stat(bytes, name) {
  const [bit, width] = OFFSETS[name];
  let value = 0;
  for (let i = 0; i < width; i += 1) value += ((bytes[(320 + bit + i) >> 3] >> ((320 + bit + i) & 7)) & 1) * 2 ** i;
  return value;
}

export function savedGame({ proReady = 0, nemesis = '', ...stats } = {}) {
  const bytes = new Uint8Array(39272);
  bytes[7] = 104;
  for (const start of [5708, 7141]) {
    GUNS.forEach(([primary, secondary], i) => {
      const at = start + i * 280;
      for (const [offset, value] of [...CLASS_FIELDS, [48, primary], [152, secondary]]) write(bytes, at + offset, 8, value);
    });
  }
  [193, 194, 203].forEach((id, i) => write(bytes, 7117 + i * 8, 8, id));
  for (const [name, value] of Object.entries(stats)) write(bytes, ...OFFSETS[name], value);
  [...nemesis].forEach((letter, i) => write(bytes, 512 + 8 * i, 8, letter.charCodeAt(0)));
  if (proReady) write(bytes, 70532 + proReady * 671, 3, 7);
  return { 'save/progress.bin': btoa(String.fromCharCode(...bytes.subarray(0, 20000)) + String.fromCharCode(...bytes.subarray(20000))) };
}
