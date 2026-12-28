// @vitest-environment node
import {describe, expect, it} from 'vitest';
import {
  CANNOT_READ,
  NATURES,
  SAVE_BYTES,
  SECTOR_BYTES,
  SECTOR_SIGNATURE,
  SLOT_SECTORS,
  parseGen3Save,
  substructOrder,
} from './gen3Boxes.js';
import {itemName} from './gen3Items.js';
import {SPECIES_DATA_SOURCE, speciesName} from './gen3Species.js';
import {buildSyntheticSave, makePid, writeU16, writeU32} from './gen3Save.fixture.js';

describe('gen3Boxes', () => {
  it('records species data sources and licences and falls back for unknown IDs', () => {
    expect(SPECIES_DATA_SOURCE.sources.length).toBeGreaterThanOrEqual(2);
    expect(SPECIES_DATA_SOURCE.sources.every(source => source.url && source.license)).toBe(true);
    expect(speciesName(94, 'frlg')).toBe('Gengar');
    expect(speciesName(94, 'cfru')).toBe('Gengar');
    expect(speciesName(923, 'cfru')).toBe('Meowscarada');
    expect(speciesName(923, 'frlg')).toBe('Species 923');
    expect(speciesName(1999, 'cfru')).toBe('Species 1999');
  });

  it('parses a FireRed save across all four substructure positions that move species', () => {
    const otId = 0x11112222;
    const gAt0 = makePid({orderMod: 0, nature: 10, otId, shiny: true});
    const gAt1 = makePid({orderMod: 6, nature: 3, otId, shiny: false});
    const gAt2 = makePid({orderMod: 8, nature: 15, otId, shiny: false});
    const gAt3 = makePid({orderMod: 9, nature: 13, otId, shiny: true});

    expect(substructOrder(gAt0).indexOf('G')).toBe(0);
    expect(substructOrder(gAt1).indexOf('G')).toBe(1);
    expect(substructOrder(gAt2).indexOf('G')).toBe(2);
    expect(substructOrder(gAt3).indexOf('G')).toBe(3);

    const save = buildSyntheticSave({
      layout: 'frlg',
      rtcTrailer: 16,
      slot0: {
        counter: 5,
        rotation: 4,
        trainer: {name: 'Leaf', gender: 1, trainerId: 1234, secretId: 5678, hours: 10, minutes: 20, seconds: 30},
        party: [
          {speciesId: 6, nickname: 'Blaze', level: 64, heldItemId: 200, otId, personality: gAt0},
          {speciesId: 25, nickname: 'Spark', level: 42, heldItemId: 0, otId, personality: gAt1},
        ],
        boxes: [
          {box: 1, slot: 1, speciesId: 131, nickname: 'Nessie', level: 35, heldItemId: 181, otId, personality: gAt2},
          {box: 3, slot: 10, speciesId: 94, nickname: 'Spooky', level: 55, heldItemId: 196, otId, personality: gAt3},
          {box: 4, slot: 2, speciesId: 143, nickname: 'Broken', level: 30, otId, personality: gAt1, badChecksum: true},
        ],
        boxNames: {3: 'Ghosts'},
      },
    });

    const parsed = parseGen3Save(save);
    expect(parsed.ok).toBe(true);
    expect(parsed.layout).toBe('frlg');
    expect(parsed.trainer).toEqual({
      name: 'Leaf',
      gender: 'female',
      trainerId: 1234,
      secretId: 5678,
      playSeconds: 10 * 3600 + 20 * 60 + 30,
    });
    expect(parsed.party).toHaveLength(2);
    expect(parsed.party[0]).toMatchObject({
      species: 'Charizard',
      nickname: 'Blaze',
      level: 64,
      shiny: true,
      heldItemId: 200,
      heldItem: 'Leftovers',
      nature: NATURES[10],
      box: null,
      slot: 1,
      damaged: false,
    });
    expect(parsed.party[1]).toMatchObject({
      species: 'Pikachu',
      nickname: 'Spark',
      level: 42,
      shiny: false,
      heldItemId: null,
      nature: NATURES[3],
      slot: 2,
    });
    expect(parsed.boxes).toHaveLength(14);
    expect(parsed.boxes[0].slots[0]).toMatchObject({
      species: 'Lapras',
      nickname: 'Nessie',
      level: 35,
      shiny: false,
      heldItemId: 181,
      nature: NATURES[15],
      box: 1,
      slot: 1,
      row: 1,
      column: 1,
    });
    expect(parsed.boxes[1].slots.every(slot => slot === null)).toBe(true);
    expect(parsed.boxes[2].name).toBe('Ghosts');
    expect(parsed.boxes[2].slots[9]).toMatchObject({
      species: 'Gengar',
      nickname: 'Spooky',
      level: 55,
      shiny: true,
      heldItemId: 196,
      nature: NATURES[13],
      box: 3,
      slot: 10,
      row: 2,
      column: 4,
    });
    expect(parsed.boxes[3].slots[1]).toEqual({
      species: null,
      speciesId: null,
      nickname: '',
      level: null,
      shiny: false,
      heldItemId: null,
      heldItem: null,
      nature: null,
      isEgg: false,
      damaged: true,
      box: 4,
      slot: 2,
      row: 1,
      column: 2,
    });
  });

  it('decodes all 24 vanilla substructure permutations accurately', () => {
    const boxes = [];
    for (let mod = 0; mod < 24; mod += 1) {
      const pid = makePid({orderMod: mod, nature: mod, otId: 0x01020304, shiny: false});
      boxes.push({box: 1, slot: mod + 1, speciesId: 1 + mod, level: 20 + mod, otId: 0x01020304, personality: pid});
    }
    const save = buildSyntheticSave({layout: 'frlg', slot0: {counter: 1, boxes}});
    const parsed = parseGen3Save(save);
    expect(parsed.ok).toBe(true);
    for (let mod = 0; mod < 24; mod += 1) {
      expect(parsed.boxes[0].slots[mod]).toMatchObject({
        speciesId: 1 + mod,
        species: speciesName(1 + mod, 'frlg'),
        level: 20 + mod,
        nature: NATURES[mod],
        damaged: false,
      });
    }
  });

  it('parses an Emerald save with Emerald party offsets and section sizes', () => {
    const otId = 0x22223333;
    const pid = makePid({orderMod: 14, nature: 15, otId, shiny: false});
    const save = buildSyntheticSave({
      layout: 'emerald',
      slot0: {
        counter: 12,
        rotation: 9,
        trainer: {name: 'May', gender: 1, trainerId: 9001, secretId: 42, hours: 3, minutes: 5, seconds: 7},
        party: [{speciesId: 277, nickname: 'Twig', level: 16, heldItemId: 133, otId, personality: pid}],
        boxes: [{box: 2, slot: 15, speciesId: 400, nickname: 'Iron', level: 50, otId, personality: pid}],
      },
    });
    const parsed = parseGen3Save(save);
    expect(parsed.ok).toBe(true);
    expect(parsed.layout).toBe('emerald');
    expect(parsed.trainer.name).toBe('May');
    expect(parsed.party[0]).toMatchObject({species: 'Treecko', nickname: 'Twig', level: 16, heldItemId: 133, heldItem: 'Cheri Berry', nature: 'Modest'});
    expect(parsed.boxes[0].slots.every(slot => slot === null)).toBe(true);
    expect(parsed.boxes[1].slots[14]).toMatchObject({species: 'Metagross', nickname: 'Iron', level: 50, box: 2, row: 3, column: 3});
  });

  it('detects CFRU from the save data alone and reads all 25 compressed boxes including auxiliary sectors', () => {
    const otId = 0x55556666;
    const shinyPid = makePid({orderMod: 0, nature: 10, otId, shiny: true});
    const normalPid = makePid({orderMod: 0, nature: 3, otId, shiny: false});
    const save = buildSyntheticSave({
      layout: 'cfru',
      slot0: {
        counter: 20,
        rotation: 11,
        trainer: {name: 'Red', gender: 0, trainerId: 3141, secretId: 2718, hours: 40, minutes: 0, seconds: 0},
        party: [
          {speciesId: 923, nickname: 'Mask', level: 72, heldItemId: 280, otId, personality: shinyPid},
          {speciesId: 1999, nickname: 'Mystery', level: 40, otId, personality: normalPid},
        ],
        boxes: [
          {box: 3, slot: 10, speciesId: 94, nickname: 'Shadow', level: 60, heldItemId: 196, otId, personality: normalPid},
          {box: 20, slot: 22, speciesId: 842, nickname: 'Hammer', level: 65, otId, personality: shinyPid},
          {box: 23, slot: 4, speciesId: 1367, nickname: 'Bolt', level: 85, otId, personality: normalPid},
          {box: 25, slot: 30, speciesId: 1375, nickname: 'Chill', level: 50, otId, personality: normalPid},
          {box: 1, slot: 1, speciesId: 94, nickname: 'Corrupt', level: 50, otId, personality: normalPid, badEgg: true},
        ],
        boxNames: {1: 'Main', 20: 'Aux20', 25: 'LastBox'},
      },
    });

    const parsed = parseGen3Save(save);
    expect(parsed.ok).toBe(true);
    expect(parsed.layout).toBe('cfru');
    expect(parsed.boxes).toHaveLength(25);
    expect(parsed.party[0]).toMatchObject({species: 'Meowscarada', nickname: 'Mask', level: 72, shiny: true, heldItemId: 280, heldItem: 'Meteorite', nature: 'Timid'});
    expect(parsed.party[1]).toMatchObject({species: 'Species 1999', nickname: 'Mystery', level: 40});
    expect(parsed.boxes[0].slots[0]).toMatchObject({damaged: true, species: null, nickname: '', nature: null});
    expect(parsed.boxes[1].slots.every(slot => slot === null)).toBe(true);
    expect(parsed.boxes[2].slots[9]).toMatchObject({species: 'Gengar', nickname: 'Shadow', level: 60, box: 3, row: 2, column: 4});
    expect(parsed.boxes[19].name).toBe('Aux20');
    expect(parsed.boxes[19].slots[21]).toMatchObject({species: 'Tinkaton', nickname: 'Hammer', level: 65, shiny: true, box: 20, row: 4, column: 4});
    expect(parsed.boxes[22].slots[3]).toMatchObject({species: 'Raging Bolt', nickname: 'Bolt', level: 85, box: 23, row: 1, column: 4});
    expect(parsed.boxes[24].name).toBe('LastBox');
    expect(parsed.boxes[24].slots[29]).toMatchObject({species: 'Chillet', nickname: 'Chill', level: 50, box: 25, row: 5, column: 6});
  });

  it('detects minimal CFRU saves without parasite tail bytes and ignores 0xFF-filled auxiliary sectors', () => {
    const save = buildSyntheticSave({
      layout: 'cfru',
      fillAuxFF: true,
      slot0: {
        counter: 1,
        parasite: false,
        party: [{speciesId: 4, nickname: 'Charm', level: 5}],
      },
    });
    const parsed = parseGen3Save(save);
    expect(parsed.ok).toBe(true);
    expect(parsed.layout).toBe('cfru');
    expect(parsed.party[0]).toMatchObject({species: 'Charmander', level: 5});
    expect(parsed.boxes[19].slots.every(slot => slot === null)).toBe(true);
    expect(parsed.boxes[20].slots.every(slot => slot === null)).toBe(true);
  });

  it('picks the newest valid slot, falls back when newer slot is corrupt, and handles counter wraparound', () => {
    const newerSlot1 = buildSyntheticSave({
      layout: 'cfru',
      slot0: {counter: 10, trainer: {name: 'Old'}, party: [{speciesId: 1, level: 10}]},
      slot1: {counter: 11, trainer: {name: 'New'}, party: [{speciesId: 3, level: 36}]},
    });
    const parsed1 = parseGen3Save(newerSlot1);
    expect(parsed1.ok).toBe(true);
    expect(parsed1.slotIndex).toBe(1);
    expect(parsed1.trainer.name).toBe('New');
    expect(parsed1.party[0].species).toBe('Venusaur');

    const corruptNewer = buildSyntheticSave({
      layout: 'cfru',
      slot0: {counter: 10, trainer: {name: 'Safe'}, party: [{speciesId: 1, level: 10}]},
      slot1: {counter: 11, trainer: {name: 'Broken'}, corruptSection: 5, party: [{speciesId: 3, level: 36}]},
    });
    const parsed2 = parseGen3Save(corruptNewer);
    expect(parsed2.ok).toBe(true);
    expect(parsed2.slotIndex).toBe(0);
    expect(parsed2.trainer.name).toBe('Safe');

    const wrapped = buildSyntheticSave({
      layout: 'frlg',
      slot0: {counter: 0xFFFFFFFE, trainer: {name: 'Before'}},
      slot1: {counter: 0, trainer: {name: 'After'}},
    });
    const parsed3 = parseGen3Save(wrapped);
    expect(parsed3.ok).toBe(true);
    expect(parsed3.slotIndex).toBe(1);
    expect(parsed3.trainer.name).toBe('After');

    const maxInvalid = buildSyntheticSave({
      layout: 'frlg',
      slot0: {counter: 0xFFFFFFFF, trainer: {name: 'Bad'}},
    });
    expect(parseGen3Save(maxInvalid)).toMatchObject({ok: false, error: CANNOT_READ});
  });

  it('returns a clear cannot-read result for unknown layouts and survives 10,000 random or truncated inputs without throwing', () => {
    expect(parseGen3Save(null)).toMatchObject({ok: false, error: CANNOT_READ});
    expect(parseGen3Save(new Uint8Array(0))).toMatchObject({ok: false, error: CANNOT_READ});
    expect(parseGen3Save(new Uint8Array(SAVE_BYTES))).toMatchObject({ok: false, error: CANNOT_READ});
    expect(parseGen3Save(new Uint8Array(SAVE_BYTES).fill(0xFF))).toMatchObject({ok: false, error: CANNOT_READ});

    let seed = 0x12345678;
    const nextByte = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed >>> 24;
    };

    const pool = new Uint8Array(SAVE_BYTES + 64);
    for (let i = 0; i < pool.length; i += 1) pool[i] = nextByte();

    for (let i = 0; i < 10_000; i += 1) {
      let input;
      if (i < 3000) {
        const len = seed % 4096;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        input = pool.subarray(i % 2048, (i % 2048) + len);
      } else if (i < 6000) {
        const len = 65536 + (i * 19) % 65535;
        input = pool.subarray(0, len);
      } else {
        const offset = i % 64;
        input = pool.subarray(offset, offset + SAVE_BYTES);
        if (i % 10 === 0) {
          const copy = new Uint8Array(SAVE_BYTES);
          copy.set(input);
          for (let s = 0; s < SLOT_SECTORS; s += 1) {
            writeU16(copy, s * SECTOR_BYTES + 0xFF4, s);
            writeU32(copy, s * SECTOR_BYTES + 0xFF8, SECTOR_SIGNATURE);
            writeU32(copy, s * SECTOR_BYTES + 0xFFC, i);
            writeU16(copy, s * SECTOR_BYTES + 0xFF6, nextByte());
          }
          input = copy;
        }
      }
      const result = parseGen3Save(input);
      expect(typeof result.ok).toBe('boolean');
      if (!result.ok) expect(result.error).toBe(CANNOT_READ);
    }
  });
});

it('names an item number a hack reused only in hack saves', () => {
  expect(itemName(710)).toBe('Weakness Policy');
  expect(itemName(710, 'frlg')).toBe('Item #710');
  expect(itemName(88)).toBe('Protector');
  expect(itemName(88, 'emerald')).toBe('Item #88');
  expect(itemName(5000)).toBe('Item #5000');
});
