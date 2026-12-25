import {
  SAVE_BYTES,
  SECTOR_BYTES,
  SECTOR_SIGNATURE,
  SLOT_SECTORS,
  sectionChecksum,
  substructOrder,
} from './gen3Boxes.js';
import {expForLevel, growthRateFor, speciesName} from './gen3Species.js';

const ENCODE_CHAR = {' ': 0x00, '!': 0xAB, '?': 0xAC, '.': 0xAD, '-': 0xAE, "'": 0xB4, 'é': 0x1B};
for (let i = 0; i < 10; i += 1) ENCODE_CHAR[String(i)] = 0xA1 + i;
for (let i = 0; i < 26; i += 1) {
  ENCODE_CHAR[String.fromCharCode(65 + i)] = 0xBB + i;
  ENCODE_CHAR[String.fromCharCode(97 + i)] = 0xD5 + i;
}

const SECTION_SIZES = {
  cfru: [0xF24, 0xFF0, 0xFF0, 0xFF0, 0xD98, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0xFF0, 0x450],
  frlg: [0xF24, 0xF80, 0xF80, 0xF80, 0xEE8, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0x7D0],
  emerald: [0xF2C, 0xF80, 0xF80, 0xF80, 0xF08, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0xF80, 0x7D0],
};

const CFRU_PC_REGIONS = [
  [5, 4, 4080], [6, 0, 4080], [7, 0, 4080], [8, 0, 4080], [9, 0, 4080],
  [10, 0, 4080], [11, 0, 4080], [12, 0, 4080], [13, 0, 424],
  [30, 2828, 4080], [31, 0, 3968],
  [2, 3864, 4080], [3, 0, 3264],
  [0, 176, 1916],
];

export function writeU16(buf, offset, value) {
  buf[offset] = value & 0xFF;
  buf[offset + 1] = (value >>> 8) & 0xFF;
}

export function writeU32(buf, offset, value) {
  const v = value >>> 0;
  buf[offset] = v & 0xFF;
  buf[offset + 1] = (v >>> 8) & 0xFF;
  buf[offset + 2] = (v >>> 16) & 0xFF;
  buf[offset + 3] = (v >>> 24) & 0xFF;
}

function encodeGen3Text(text, length) {
  const out = new Uint8Array(length);
  out.fill(0xFF);
  for (let i = 0; i < Math.min(text.length, length); i += 1) {
    out[i] = ENCODE_CHAR[text[i]] ?? 0xAC;
  }
  return out;
}

function expFor(speciesId, level, layout) {
  const rate = growthRateFor(speciesId, layout) ?? 0;
  return expForLevel(rate, level);
}

export function makePid({orderMod = 0, nature = 0, otId = 0x12345678, shiny = false}) {
  const tid = otId & 0xFFFF;
  const sid = (otId >>> 16) & 0xFFFF;
  const startSv = shiny ? 0 : 8;
  const endSv = shiny ? 8 : 16;
  for (let sv = startSv; sv < endSv; sv += 1) {
    for (let low = 0; low < 0x10000; low += 1) {
      const high = (tid ^ sid ^ low ^ sv) & 0xFFFF;
      const pid = (((high << 16) | low) >>> 0);
      if (pid % 24 === orderMod && pid % 25 === nature) return pid;
    }
  }
  throw new Error('Could not find matching PID');
}

function buildVanillaMon({
  speciesId,
  nickname = '',
  level = 50,
  heldItemId = 0,
  otId = 0x00420007,
  personality = 0x00010000,
  isParty = false,
  isEgg = false,
  badChecksum = false,
  badEgg = false,
  layout = 'frlg',
}) {
  const raw = new Uint8Array(isParty ? 100 : 80);
  writeU32(raw, 0, personality);
  writeU32(raw, 4, otId);
  raw.set(encodeGen3Text(nickname || speciesName(speciesId, layout), 10), 8);
  raw[0x12] = 2;
  raw[0x13] = (badEgg ? 0x01 : 0) | 0x02 | (isEgg ? 0x04 : 0);
  raw.set(encodeGen3Text('Red', 7), 0x14);

  const plain = new Uint8Array(48);
  const order = substructOrder(personality);
  const gAt = order.indexOf('G') * 12;
  const mAt = order.indexOf('M') * 12;

  writeU16(plain, gAt, speciesId);
  writeU16(plain, gAt + 2, heldItemId);
  writeU32(plain, gAt + 4, expFor(speciesId, level, layout));
  writeU32(plain, mAt + 4, (isEgg ? (1 << 30) : 0) >>> 0);

  let checksum = 0;
  for (let i = 0; i < 48; i += 2) {
    checksum = (checksum + (plain[i] | (plain[i + 1] << 8))) & 0xFFFF;
  }
  writeU16(raw, 0x1C, badChecksum ? ((checksum ^ 0x1234) & 0xFFFF) : checksum);

  const key = (personality ^ otId) >>> 0;
  for (let i = 0; i < 48; i += 4) {
    const word = (plain[i] | (plain[i + 1] << 8) | (plain[i + 2] << 16) | (plain[i + 3] << 24)) >>> 0;
    writeU32(raw, 0x20 + i, (word ^ key) >>> 0);
  }

  if (isParty) {
    raw[0x54] = level;
    writeU16(raw, 0x56, 100);
    writeU16(raw, 0x58, 100);
  }
  return raw;
}

function buildCfruPartyMon({
  speciesId,
  nickname = '',
  level = 50,
  heldItemId = 0,
  otId = 0x00420007,
  personality = 0x00010000,
  isEgg = false,
  badEgg = false,
  exp = null,
}) {
  const raw = new Uint8Array(100);
  writeU32(raw, 0, personality);
  writeU32(raw, 4, otId);
  raw.set(encodeGen3Text(nickname || speciesName(speciesId, 'cfru'), 10), 8);
  raw[0x12] = 2;
  raw[0x13] = (badEgg ? 0x01 : 0) | 0x02 | (isEgg ? 0x04 : 0);
  raw.set(encodeGen3Text('Red', 7), 0x14);
  writeU16(raw, 0x20, speciesId);
  writeU16(raw, 0x22, heldItemId);
  writeU32(raw, 0x24, exp ?? expFor(speciesId, level, 'cfru'));
  writeU32(raw, 0x48, (isEgg ? (1 << 30) : 0) >>> 0);
  raw[0x54] = level;
  return raw;
}

function buildCfruBoxMon({
  speciesId,
  nickname = '',
  level = 50,
  heldItemId = 0,
  otId = 0x00420007,
  personality = 0x00010000,
  isEgg = false,
  badEgg = false,
  exp = null,
}) {
  const raw = new Uint8Array(58);
  writeU32(raw, 0, personality);
  writeU32(raw, 4, otId);
  raw.set(encodeGen3Text(nickname || speciesName(speciesId, 'cfru'), 10), 8);
  raw[0x12] = 2;
  raw[0x13] = (badEgg ? 0x01 : 0) | 0x02 | (isEgg ? 0x04 : 0);
  raw.set(encodeGen3Text('Red', 7), 0x14);
  writeU16(raw, 0x1C, speciesId);
  writeU16(raw, 0x1E, heldItemId);
  writeU32(raw, 0x20, exp ?? expFor(speciesId, level, 'cfru'));
  writeU32(raw, 0x36, (isEgg ? (1 << 30) : 0) >>> 0);
  return raw;
}

export function buildSyntheticSave({
  layout = 'cfru',
  slot0 = null,
  slot1 = null,
  rtcTrailer = 0,
  fillAuxFF = false,
} = {}) {
  const data = new Uint8Array(SAVE_BYTES + rtcTrailer);
  if (fillAuxFF) data.fill(0xFF, 30 * SECTOR_BYTES, 32 * SECTOR_BYTES);

  const writeSlot = (slotIndex, spec) => {
    if (!spec) return;
    const slotLayout = spec.layout || layout;
    const rotation = spec.rotation ?? slotIndex * 3;
    const counter = spec.counter ?? (slotIndex + 1);
    const sections = Array.from({length: SLOT_SECTORS}, () => new Uint8Array(SECTOR_BYTES));

    const trainer = spec.trainer || {name: 'Red', gender: 0, trainerId: 7, secretId: 66, hours: 12, minutes: 34, seconds: 56};
    sections[0].set(encodeGen3Text(trainer.name, 8), 0);
    sections[0][8] = trainer.gender ?? 0;
    writeU16(sections[0], 0x0A, trainer.trainerId ?? 7);
    writeU16(sections[0], 0x0C, trainer.secretId ?? 66);
    writeU16(sections[0], 0x0E, trainer.hours ?? 0);
    sections[0][0x10] = trainer.minutes ?? 0;
    sections[0][0x11] = trainer.seconds ?? 0;
    if (slotLayout === 'frlg') writeU32(sections[0], 0xAC, 1);
    if (slotLayout === 'emerald') writeU32(sections[0], 0xAC, 0x5A3C19E7);

    const party = spec.party || [];
    const partyCountAt = slotLayout === 'emerald' ? 0x234 : 0x34;
    const partyListAt = slotLayout === 'emerald' ? 0x238 : 0x38;
    sections[1][partyCountAt] = party.length;
    party.forEach((mon, index) => {
      const encoded = slotLayout === 'cfru'
        ? buildCfruPartyMon(mon)
        : buildVanillaMon({...mon, isParty: true, layout: slotLayout});
      sections[1].set(encoded, partyListAt + index * 100);
    });

    const boxMons = spec.boxes || [];
    const boxNames = spec.boxNames || {};
    if (slotLayout === 'cfru') {
      const totalBytes = CFRU_PC_REGIONS.reduce((sum, [, s, e]) => sum + (e - s), 0);
      const stream = new Uint8Array(totalBytes);
      for (const mon of boxMons) {
        const index = (mon.box - 1) * 30 + (mon.slot - 1);
        stream.set(buildCfruBoxMon(mon), index * 58);
      }
      let cursor = 0;
      for (const [regionId, start, end] of CFRU_PC_REGIONS) {
        const len = end - start;
        const slice = stream.subarray(cursor, cursor + len);
        if (regionId < SLOT_SECTORS) {
          sections[regionId].set(slice, start);
        } else if (!fillAuxFF || slice.some(byte => byte !== 0)) {
          data.set(slice, regionId * SECTOR_BYTES + start);
        }
        cursor += len;
      }
      for (let b = 0; b < 25; b += 1) {
        const name = boxNames[b + 1] ?? `BOX${b + 1}`;
        const nameOffset = b < 14 ? 0x3C4 + b * 9 : 0x3C4 - (b - 13) * 9;
        sections[13].set(encodeGen3Text(name, 9), nameOffset);
      }
      if (spec.parasite !== false) {
        sections[0][0xF30] = 0x5A;
        sections[4][0xDA0] = 0xA5;
        sections[13][0x460] = 0x3C;
      }
    } else {
      const stream = new Uint8Array(8 * 0xF80 + 0x7D0);
      for (const mon of boxMons) {
        const index = (mon.box - 1) * 30 + (mon.slot - 1);
        stream.set(buildVanillaMon({...mon, isParty: false, layout: slotLayout}), 4 + index * 80);
      }
      for (let b = 0; b < 14; b += 1) {
        const name = boxNames[b + 1] ?? `BOX${b + 1}`;
        stream.set(encodeGen3Text(name, 9), 0x8344 + b * 9);
      }
      for (let id = 5; id <= 12; id += 1) {
        sections[id].set(stream.subarray((id - 5) * 0xF80, (id - 4) * 0xF80), 0);
      }
      sections[13].set(stream.subarray(8 * 0xF80, 8 * 0xF80 + 0x7D0), 0);
    }

    const sizes = SECTION_SIZES[slotLayout];
    for (let id = 0; id < SLOT_SECTORS; id += 1) {
      const sector = sections[id];
      let sum = sectionChecksum(sector, 0, sizes[id]);
      if (spec.corruptSection === id) sum = (sum ^ 0xFFFF) & 0xFFFF;
      writeU16(sector, 0xFF4, id);
      writeU16(sector, 0xFF6, sum);
      writeU32(sector, 0xFF8, spec.signature ?? SECTOR_SIGNATURE);
      writeU32(sector, 0xFFC, counter);
      const physical = slotIndex * SLOT_SECTORS + ((id + rotation) % SLOT_SECTORS);
      data.set(sector, physical * SECTOR_BYTES);
    }
  };

  writeSlot(0, slot0);
  writeSlot(1, slot1);
  return data;
}
