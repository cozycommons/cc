import {itemName} from './gen3Items.js';
import {growthRateFor, levelFromExp, speciesName} from './gen3Species.js';

export const SAVE_BYTES = 128 * 1024;
export const SECTOR_BYTES = 0x1000;
export const SLOT_SECTORS = 14;
export const SECTOR_SIGNATURE = 0x08012025;
export const MAX_SAVE_COUNT = 0xFFFFFFFE;
export const CANNOT_READ = 'Cannot read this save.';

export const NATURES = [
  'Hardy', 'Lonely', 'Brave', 'Adamant', 'Naughty',
  'Bold', 'Docile', 'Relaxed', 'Impish', 'Lax',
  'Timid', 'Hasty', 'Serious', 'Jolly', 'Naive',
  'Modest', 'Mild', 'Quiet', 'Bashful', 'Rash',
  'Calm', 'Gentle', 'Sassy', 'Careful', 'Quirky',
];

const SUBSTRUCT_ORDERS = [
  'GAEM', 'GAME', 'GEAM', 'GEMA', 'GMAE', 'GMEA',
  'AGEM', 'AGME', 'AEGM', 'AEMG', 'AMGE', 'AMEG',
  'EGAM', 'EGMA', 'EAGM', 'EAMG', 'EMGA', 'EMAG',
  'MGAE', 'MGEA', 'MAGE', 'MAEG', 'MEGA', 'MEAG',
];

const CFRU_SECTION_SIZES = [0xF24, 0xFF0, 0xFF0, 0xFF0, 0xD98, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0x450];
const FRLG_SECTION_SIZES = [0xF24, 0xF80, 0xF80, 0xF80, 0xEE8, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0x7D0];
const EMERALD_SECTION_SIZES = [0xF2C, 0xF80, 0xF80, 0xF80, 0xF08, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0x7D0];

const CFRU_PC_REGIONS = [
  [5, 4, 4080],
  [6, 0, 4080],
  [7, 0, 4080],
  [8, 0, 4080],
  [9, 0, 4080],
  [10, 0, 4080],
  [11, 0, 4080],
  [12, 0, 4080],
  [13, 0, 424],
  [30, 2828, 4080],
  [31, 0, 3968],
  [2, 3864, 4080],
  [3, 0, 3264],
  [0, 176, 1916],
];

const LAYOUT_LABELS = {
  cfru: 'CFRU / Radical Red',
  frlg: 'FireRed / LeafGreen',
  emerald: 'Emerald',
  rs: 'Ruby / Sapphire',
};

const MAX_EXPERIENCE = 2_000_000;
const BOX_SLOTS = 30;
const BOX_COLUMNS = 6;
const VANILLA_BOXES = 14;
const CFRU_BOXES = 25;
const VANILLA_BOX_MON_SIZE = 80;
const CFRU_BOX_MON_SIZE = 58;
const PARTY_MON_SIZE = 100;
const MAX_PARTY = 6;

const CHAR_MAP = {
  0x00: ' ', 0x01: 'À', 0x02: 'Á', 0x03: 'Â', 0x04: 'Ç', 0x05: 'È', 0x06: 'É', 0x07: 'Ê',
  0x08: 'Ë', 0x09: 'Ì', 0x0B: 'Î', 0x0C: 'Ï', 0x0D: 'Ò', 0x0E: 'Ó', 0x0F: 'Ô', 0x10: 'Œ',
  0x11: 'Ù', 0x12: 'Ú', 0x13: 'Û', 0x14: 'Ñ', 0x15: 'ß', 0x16: 'à', 0x17: 'á', 0x19: 'ç',
  0x1A: 'è', 0x1B: 'é', 0x1C: 'ê', 0x1D: 'ë', 0x1E: 'ì', 0x20: 'î', 0x21: 'ï', 0x22: 'ò',
  0x23: 'ó', 0x24: 'ô', 0x25: 'œ', 0x26: 'ù', 0x27: 'ú', 0x28: 'û', 0x29: 'ñ', 0x2A: 'º',
  0x2B: 'ª', 0x2D: '&', 0x2E: '+', 0x35: '=', 0x36: ';', 0x51: '¿', 0x52: '¡', 0x5A: 'Í',
  0x5B: '%', 0x5C: '(', 0x5D: ')', 0x68: 'â', 0x6F: 'í', 0x85: '<', 0x86: '>',
  0xAB: '!', 0xAC: '?', 0xAD: '.', 0xAE: '-', 0xAF: '·', 0xB0: '…', 0xB1: '“', 0xB2: '”',
  0xB3: '‘', 0xB4: "'", 0xB5: '♂', 0xB6: '♀', 0xB7: '¥', 0xB8: ',', 0xB9: '×', 0xBA: '/',
  0xF0: ':', 0xF1: 'Ä', 0xF2: 'Ö', 0xF3: 'Ü', 0xF4: 'ä', 0xF5: 'ö', 0xF6: 'ü',
};
for (let i = 0; i < 10; i += 1) CHAR_MAP[0xA1 + i] = String(i);
for (let i = 0; i < 26; i += 1) {
  CHAR_MAP[0xBB + i] = String.fromCharCode(65 + i);
  CHAR_MAP[0xD5 + i] = String.fromCharCode(97 + i);
}

function u16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function allEqual(bytes, value) {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== value) return false;
  }
  return true;
}

function isShiny(otId, personality) {
  const tid = otId & 0xFFFF;
  const sid = (otId >>> 16) & 0xFFFF;
  const low = personality & 0xFFFF;
  const high = (personality >>> 16) & 0xFFFF;
  return ((tid ^ sid ^ low ^ high) & 0xFFFF) < 8;
}

function slotPlace(box, slot) {
  if (box == null) return {box: null, slot, row: null, column: null};
  return {
    box,
    slot,
    row: Math.floor((slot - 1) / BOX_COLUMNS) + 1,
    column: ((slot - 1) % BOX_COLUMNS) + 1,
  };
}

function damagedMon(box, slot, isEgg = false) {
  return {
    species: null,
    speciesId: null,
    nickname: '',
    level: null,
    shiny: false,
    heldItemId: null,
    heldItem: null,
    nature: null,
    isEgg,
    damaged: true,
    ...slotPlace(box, slot),
  };
}

function unreadable() {
  return {
    ok: false,
    layout: null,
    layoutLabel: null,
    saveCount: null,
    slotIndex: null,
    error: CANNOT_READ,
    trainer: null,
    party: [],
    boxes: [],
  };
}

export function decodeGen3Text(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const code = bytes[i];
    if (code === 0xFF) break;
    out += CHAR_MAP[code] ?? '?';
  }
  return out.trim();
}

export function substructOrder(personality) {
  return SUBSTRUCT_ORDERS[(personality >>> 0) % 24];
}

export function sectionChecksum(bytes, start, length) {
  let sum = 0;
  const end = start + (length & ~3);
  for (let at = start; at < end; at += 4) {
    sum = (sum + u32(bytes, at)) >>> 0;
  }
  return ((sum >>> 16) + (sum & 0xFFFF)) & 0xFFFF;
}

function isNewerCounter(candidate, current) {
  const diff = (candidate - current) >>> 0;
  return diff > 0 && diff < 0x80000000;
}

function readSlot(bytes, slotIndex) {
  const offsets = new Int32Array(SLOT_SECTORS).fill(-1);
  let count = null;
  let cfruOk = true;
  let frlgOk = true;
  let emeraldOk = true;

  for (let i = 0; i < SLOT_SECTORS; i += 1) {
    const start = (slotIndex * SLOT_SECTORS + i) * SECTOR_BYTES;
    const id = u16(bytes, start + 0xFF4);
    const stored = u16(bytes, start + 0xFF6);
    const signature = u32(bytes, start + 0xFF8);
    const counter = u32(bytes, start + 0xFFC);

    if (signature !== SECTOR_SIGNATURE || id >= SLOT_SECTORS || offsets[id] !== -1 || counter > MAX_SAVE_COUNT) {
      return null;
    }
    if (count === null) count = counter;
    else if (counter !== count) return null;

    offsets[id] = start;
    if (cfruOk && sectionChecksum(bytes, start, CFRU_SECTION_SIZES[id]) !== stored) cfruOk = false;
    if (frlgOk && sectionChecksum(bytes, start, FRLG_SECTION_SIZES[id]) !== stored) frlgOk = false;
    if (emeraldOk && sectionChecksum(bytes, start, EMERALD_SECTION_SIZES[id]) !== stored) emeraldOk = false;
  }

  if (!cfruOk && !frlgOk && !emeraldOk) return null;
  return {slotIndex, count, offsets, cfruOk, frlgOk, emeraldOk};
}

function parseVanillaMon(raw, layout, box, slot, isParty) {
  if (allEqual(raw, 0x00) || allEqual(raw, 0xFF)) return null;

  const personality = u32(raw, 0);
  const otId = u32(raw, 4);
  const sanity = raw[0x13];
  const storedChecksum = u16(raw, 0x1C);
  const isBadEgg = Boolean(sanity & 0x01);
  const hasSpecies = Boolean(sanity & 0x02);
  const sanityEgg = Boolean(sanity & 0x04);

  if (personality === 0 && otId === 0 && sanity === 0 && storedChecksum === 0 && allEqual(raw.subarray(0x20, 0x50), 0x00)) {
    return null;
  }
  if (isBadEgg) return damagedMon(box, slot, sanityEgg);

  const key = (personality ^ otId) >>> 0;
  const decrypted = new Uint8Array(48);
  let sum = 0;
  for (let i = 0; i < 48; i += 4) {
    const word = (u32(raw, 0x20 + i) ^ key) >>> 0;
    decrypted[i] = word & 0xFF;
    decrypted[i + 1] = (word >>> 8) & 0xFF;
    decrypted[i + 2] = (word >>> 16) & 0xFF;
    decrypted[i + 3] = (word >>> 24) & 0xFF;
    sum = (sum + (word & 0xFFFF) + (word >>> 16)) & 0xFFFF;
  }

  if (sum !== storedChecksum) return damagedMon(box, slot, sanityEgg);

  const order = substructOrder(personality);
  const growthAt = order.indexOf('G') * 12;
  const miscAt = order.indexOf('M') * 12;

  const speciesId = u16(decrypted, growthAt);
  const heldItem = u16(decrypted, growthAt + 2);
  const exp = u32(decrypted, growthAt + 4);
  const ivsWord = u32(decrypted, miscAt + 4);
  const isEgg = sanityEgg || Boolean((ivsWord >>> 30) & 1);

  if (speciesId === 0) {
    return hasSpecies ? damagedMon(box, slot, isEgg) : null;
  }
  if (exp > MAX_EXPERIENCE) return damagedMon(box, slot, isEgg);

  const partyLevel = isParty ? raw[0x54] : 0;
  const level = isParty && partyLevel >= 1 && partyLevel <= 100
    ? partyLevel
    : levelFromExp(exp, growthRateFor(speciesId, layout));

  return {
    species: speciesName(speciesId, layout),
    speciesId,
    nickname: decodeGen3Text(raw.subarray(8, 18)),
    level,
    shiny: isShiny(otId, personality),
    heldItemId: heldItem > 0 ? heldItem : null,
    heldItem: heldItem > 0 ? itemName(heldItem, layout) : null,
    nature: NATURES[personality % 25],
    isEgg,
    damaged: false,
    ...slotPlace(box, slot),
  };
}

function parseCfruPartyMon(raw, slot) {
  if (allEqual(raw, 0x00) || allEqual(raw, 0xFF)) return null;

  const personality = u32(raw, 0);
  const otId = u32(raw, 4);
  const sanity = raw[0x13];
  const isBadEgg = Boolean(sanity & 0x01);
  const hasSpecies = Boolean(sanity & 0x02);
  const sanityEgg = Boolean(sanity & 0x04);
  const speciesId = u16(raw, 0x20);
  const heldItem = u16(raw, 0x22);
  const exp = u32(raw, 0x24);
  const ivsWord = u32(raw, 0x48);
  const levelByte = raw[0x54];
  const isEgg = sanityEgg || Boolean((ivsWord >>> 30) & 1);

  if (speciesId === 0 && (sanity & 0x07) === 0 && personality === 0 && otId === 0) {
    return null;
  }
  if (isBadEgg || speciesId === 0 || exp > MAX_EXPERIENCE || levelByte < 1 || levelByte > 100) {
    return damagedMon(null, slot, isEgg);
  }
  if (sanity !== 0 && !hasSpecies && !sanityEgg) {
    return damagedMon(null, slot, isEgg);
  }

  return {
    species: speciesName(speciesId, 'cfru'),
    speciesId,
    nickname: decodeGen3Text(raw.subarray(8, 18)),
    level: levelByte,
    shiny: isShiny(otId, personality),
    heldItemId: heldItem > 0 ? heldItem : null,
    heldItem: heldItem > 0 ? itemName(heldItem) : null,
    nature: NATURES[personality % 25],
    isEgg,
    damaged: false,
    ...slotPlace(null, slot),
  };
}

function parseCfruBoxMon(raw, box, slot) {
  if (allEqual(raw, 0x00) || allEqual(raw, 0xFF)) return null;

  const personality = u32(raw, 0);
  const otId = u32(raw, 4);
  const sanity = raw[0x13];
  const isBadEgg = Boolean(sanity & 0x01);
  const hasSpecies = Boolean(sanity & 0x02);
  const sanityEgg = Boolean(sanity & 0x04);
  const speciesId = u16(raw, 0x1C);
  const heldItem = u16(raw, 0x1E);
  const exp = u32(raw, 0x20);
  const ivsWord = u32(raw, 0x36);
  const isEgg = sanityEgg || Boolean((ivsWord >>> 30) & 1);

  if (speciesId === 0 && (sanity & 0x07) === 0 && personality === 0 && otId === 0) {
    return null;
  }
  if (isBadEgg || speciesId === 0 || exp > MAX_EXPERIENCE) {
    return damagedMon(box, slot, isEgg);
  }
  if (sanity !== 0 && !hasSpecies && !sanityEgg) {
    return damagedMon(box, slot, isEgg);
  }

  return {
    species: speciesName(speciesId, 'cfru'),
    speciesId,
    nickname: decodeGen3Text(raw.subarray(8, 18)),
    level: levelFromExp(exp, growthRateFor(speciesId, 'cfru')),
    shiny: isShiny(otId, personality),
    heldItemId: heldItem > 0 ? heldItem : null,
    heldItem: heldItem > 0 ? itemName(heldItem) : null,
    nature: NATURES[personality % 25],
    isEgg,
    damaged: false,
    ...slotPlace(box, slot),
  };
}

function hasValidBoxNameAt(bytes, offset) {
  if (offset < 0 || offset + 9 > bytes.length) return false;
  let seenChar = false;
  let terminated = false;
  for (let i = 0; i < 9; i += 1) {
    const code = bytes[offset + i];
    if (code === 0xFF) {
      terminated = true;
      break;
    }
    if (!(code in CHAR_MAP)) return false;
    if (code !== 0x00) seenChar = true;
  }
  return seenChar && terminated;
}

function countValidVanillaParty(bytes, sec1, countOffset, listOffset) {
  const count = bytes[sec1 + countOffset];
  if (count > MAX_PARTY) return -1;
  let valid = 0;
  for (let i = 0; i < count; i += 1) {
    const mon = parseVanillaMon(bytes.subarray(sec1 + listOffset + i * PARTY_MON_SIZE, sec1 + listOffset + (i + 1) * PARTY_MON_SIZE), 'frlg', null, i + 1, true);
    if (mon && !mon.damaged) valid += 1;
  }
  return valid;
}

function countValidCfruParty(bytes, sec1) {
  const count = bytes[sec1 + 0x34];
  if (count > MAX_PARTY) return -1;
  let valid = 0;
  for (let i = 0; i < count; i += 1) {
    const slice = bytes.subarray(sec1 + 0x38 + i * PARTY_MON_SIZE, sec1 + 0x38 + (i + 1) * PARTY_MON_SIZE);
    const asVanilla = parseVanillaMon(slice, 'frlg', null, i + 1, true);
    if (asVanilla && !asVanilla.damaged) continue;
    const asCfru = parseCfruPartyMon(slice, i + 1);
    if (asCfru && !asCfru.damaged) valid += 1;
  }
  return valid;
}

function buildVanillaPcStream(bytes, offsets) {
  const stream = new Uint8Array(8 * 0xF80 + 0x7D0);
  let cursor = 0;
  for (let id = 5; id <= 12; id += 1) {
    stream.set(bytes.subarray(offsets[id], offsets[id] + 0xF80), cursor);
    cursor += 0xF80;
  }
  stream.set(bytes.subarray(offsets[13], offsets[13] + 0x7D0), cursor);
  return stream;
}

function buildCfruPcStream(bytes, offsets) {
  let total = 0;
  for (const [, start, end] of CFRU_PC_REGIONS) total += end - start;
  const stream = new Uint8Array(total);
  let cursor = 0;
  for (const [regionId, start, end] of CFRU_PC_REGIONS) {
    const base = regionId < SLOT_SECTORS ? offsets[regionId] : regionId * SECTOR_BYTES;
    stream.set(bytes.subarray(base + start, base + end), cursor);
    cursor += end - start;
  }
  return stream;
}

function countSampleBoxMons(stream, recordSize, parseFn) {
  let valid = 0;
  const totalSlots = Math.floor(stream.length / recordSize);
  for (let i = 0; i < totalSlots; i += 1) {
    const mon = parseFn(stream.subarray(i * recordSize, (i + 1) * recordSize), Math.floor(i / BOX_SLOTS) + 1, (i % BOX_SLOTS) + 1);
    if (mon && !mon.damaged) valid += 1;
  }
  return valid;
}

function detectLayout(bytes, slot) {
  const {offsets, cfruOk, frlgOk, emeraldOk} = slot;
  const vanillaOk = frlgOk || emeraldOk;

  if (cfruOk && !vanillaOk) return 'cfru';

  const sec0 = offsets[0];
  const sec1 = offsets[1];
  const sec13 = offsets[13];
  const gameCode = u32(bytes, sec0 + 0xAC);

  if (cfruOk && vanillaOk) {
    let cfruScore = 0;
    let vanillaScore = 0;

    const cfruParty = countValidCfruParty(bytes, sec1);
    const frlgParty = countValidVanillaParty(bytes, sec1, 0x34, 0x38);
    const emeraldParty = countValidVanillaParty(bytes, sec1, 0x234, 0x238);

    if (cfruParty > 0) cfruScore += cfruParty * 4;
    if (frlgParty > 0) vanillaScore += frlgParty * 4;
    if (emeraldParty > 0) vanillaScore += emeraldParty * 4;

    if (hasValidBoxNameAt(bytes, sec13 + 0x3C4)) cfruScore += 3;
    if (hasValidBoxNameAt(bytes, sec13 + 0x744)) vanillaScore += 3;

    const vanillaStream = buildVanillaPcStream(bytes, offsets);
    const cfruStream = buildCfruPcStream(bytes, offsets);
    const vanillaBoxHits = countSampleBoxMons(vanillaStream.subarray(4), VANILLA_BOX_MON_SIZE, (raw, b, s) => parseVanillaMon(raw, 'frlg', b, s, false));
    const cfruBoxHits = countSampleBoxMons(cfruStream, CFRU_BOX_MON_SIZE, parseCfruBoxMon);
    if (vanillaBoxHits > 0) vanillaScore += vanillaBoxHits * 3;
    if (cfruBoxHits > 0 && vanillaBoxHits === 0) cfruScore += cfruBoxHits * 2;

    if (cfruScore > vanillaScore) return 'cfru';
  }

  if (emeraldOk && !frlgOk) return 'emerald';
  if (frlgOk && !emeraldOk) return 'frlg';

  const frlgParty = countValidVanillaParty(bytes, sec1, 0x34, 0x38);
  const emeraldParty = countValidVanillaParty(bytes, sec1, 0x234, 0x238);

  if (gameCode === 1) {
    if (emeraldParty > 0 && frlgParty <= 0) return 'emerald';
    return 'frlg';
  }
  if (gameCode !== 0) {
    if (frlgParty > 0 && emeraldParty <= 0) return 'frlg';
    return 'emerald';
  }
  if (frlgParty > 0 && emeraldParty <= 0) return 'frlg';
  if (emeraldParty > 0) return 'rs';

  const trainerName = decodeGen3Text(bytes.subarray(sec0, sec0 + 7));
  const trainerId = u32(bytes, sec0 + 0x0A);
  const hasBoxNames = hasValidBoxNameAt(bytes, sec13 + 0x744);
  if (!trainerName && trainerId === 0 && !hasBoxNames) return null;
  return 'rs';
}

function readTrainer(bytes, sec0) {
  const name = decodeGen3Text(bytes.subarray(sec0, sec0 + 7));
  const gender = bytes[sec0 + 8] === 1 ? 'female' : 'male';
  const trainerId = u16(bytes, sec0 + 0x0A);
  const secretId = u16(bytes, sec0 + 0x0C);
  const hours = u16(bytes, sec0 + 0x0E);
  const minutes = bytes[sec0 + 0x10];
  const seconds = bytes[sec0 + 0x11];
  return {
    name,
    gender,
    trainerId,
    secretId,
    playSeconds: hours * 3600 + minutes * 60 + seconds,
  };
}

function readParty(bytes, sec1, layout) {
  const countOffset = layout === 'cfru' || layout === 'frlg' ? 0x34 : 0x234;
  const listOffset = layout === 'cfru' || layout === 'frlg' ? 0x38 : 0x238;
  const rawCount = bytes[sec1 + countOffset];
  const count = rawCount <= MAX_PARTY ? rawCount : 0;
  const party = [];
  for (let i = 0; i < count; i += 1) {
    const start = sec1 + listOffset + i * PARTY_MON_SIZE;
    const raw = bytes.subarray(start, start + PARTY_MON_SIZE);
    const mon = layout === 'cfru'
      ? parseCfruPartyMon(raw, i + 1)
      : parseVanillaMon(raw, layout, null, i + 1, true);
    if (mon) party.push(mon);
  }
  return party;
}

function readVanillaBoxes(bytes, offsets, layout) {
  const stream = buildVanillaPcStream(bytes, offsets);
  const boxes = [];
  for (let b = 0; b < VANILLA_BOXES; b += 1) {
    const nameOffset = 0x8344 + b * 9;
    const name = decodeGen3Text(stream.subarray(nameOffset, nameOffset + 9)) || `Box ${b + 1}`;
    const slots = [];
    for (let s = 0; s < BOX_SLOTS; s += 1) {
      const start = 4 + (b * BOX_SLOTS + s) * VANILLA_BOX_MON_SIZE;
      slots.push(parseVanillaMon(stream.subarray(start, start + VANILLA_BOX_MON_SIZE), layout, b + 1, s + 1, false));
    }
    boxes.push({number: b + 1, name, slots});
  }
  return boxes;
}

function readCfruBoxes(bytes, offsets) {
  const stream = buildCfruPcStream(bytes, offsets);
  const sec13 = offsets[13];
  const boxes = [];
  for (let b = 0; b < CFRU_BOXES; b += 1) {
    const nameOffset = b < 14 ? sec13 + 0x3C4 + b * 9 : sec13 + 0x3C4 - (b - 13) * 9;
    const name = decodeGen3Text(bytes.subarray(nameOffset, nameOffset + 9)) || `Box ${b + 1}`;
    const slots = [];
    for (let s = 0; s < BOX_SLOTS; s += 1) {
      const start = (b * BOX_SLOTS + s) * CFRU_BOX_MON_SIZE;
      slots.push(parseCfruBoxMon(stream.subarray(start, start + CFRU_BOX_MON_SIZE), b + 1, s + 1));
    }
    boxes.push({number: b + 1, name, slots});
  }
  return boxes;
}

export function parseGen3Save(input) {
  try {
    const bytes = input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : null;
    if (!bytes || bytes.length < SAVE_BYTES) return unreadable();

    const slot0 = readSlot(bytes, 0);
    const slot1 = readSlot(bytes, 1);
    const active = slot0 && slot1
      ? (isNewerCounter(slot1.count, slot0.count) ? slot1 : slot0)
      : (slot0 || slot1);
    if (!active) return unreadable();

    const layout = detectLayout(bytes, active);
    if (!layout) return unreadable();

    const trainer = readTrainer(bytes, active.offsets[0]);
    const party = readParty(bytes, active.offsets[1], layout);
    const boxes = layout === 'cfru'
      ? readCfruBoxes(bytes, active.offsets)
      : readVanillaBoxes(bytes, active.offsets, layout);

    return {
      ok: true,
      layout,
      layoutLabel: LAYOUT_LABELS[layout],
      saveCount: active.count,
      slotIndex: active.slotIndex,
      error: null,
      trainer,
      party,
      boxes,
    };
  } catch {
    return unreadable();
  }
}
