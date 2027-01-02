import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CONQUEST_INFO, ERA_INFO, MAP_FILTERS, MAP_INFO, MODE_INFO, SCALES, TERRAINS, mapInfo } from './openbfMaps.js';
import { MISSIONS } from './openbfStory.js';

const backend = readFileSync(path.resolve('../backend/arcade/openbf_rooms.py'), 'utf8');
const backendMaps = [...backend.matchAll(/"(\w+)": OpenbfMap\("([^"]+)"/g)].map(([, id, label]) => [id, label]);

it('has a picture and a description for each of the 40 maps, under the name the server gives it', () => {
  expect(backendMaps).toHaveLength(40);
  const missionsOnly = ['bf2_spa2', 'bf2_spa4'];
  expect(Object.keys(MAP_INFO).sort()).toEqual([...backendMaps.map(([id]) => id), ...missionsOnly].sort());
  for (const [id, label] of backendMaps) expect(mapInfo(id).label).toBe(label.replace('\'', '’'));
  for (const [id, map] of Object.entries(MAP_INFO)) {
    expect(map.art, id).toMatch(/bf-map-[a-z-]+.*\.webp/);
    expect(TERRAINS, id).toContain(map.terrain);
    expect(SCALES, id).toContain(map.scale);
    expect(map.tagline, id).toMatch(/\.$/);
    expect(map.highlights.length, id).toBeGreaterThanOrEqual(2);
    expect(map.highlights.length, id).toBeLessThanOrEqual(3);
    expect(MAP_FILTERS.filter(({ id: filter, has }) => !['all', 'favorites'].includes(filter) && has(map)), id).toHaveLength(1);
  }
});

it('uses every picture, and has no picture without a map', () => {
  const files = readdirSync('src/arcade/assets').filter((file) => file.startsWith('bf-map-')).map((file) => file.replace('.webp', '')).sort();
  const used = new Set(Object.values(MAP_INFO).map(({ art }) => art.match(/bf-map-[a-z-]+/)[0]));
  expect(files).toHaveLength(29);
  expect([...used].sort()).toEqual(files);
});

it('still shows a map it does not know', () => {
  expect(mapInfo('bf1_new1', 'Endor: Village')).toMatchObject({ game: 'bf1', label: 'Endor: Village', planet: 'Endor', arena: 'Village', highlights: [] });
  expect(mapInfo('constructor').art).toBe(MAP_INFO.tat2.art);
  expect(mapInfo(undefined).label).toBe('New battlefield');
});

it('covers every mission, side, mode and era', () => {
  expect(MISSIONS.filter(({ id }) => !MAP_INFO[id])).toEqual([]);
  for (const { map, planets } of Object.values(CONQUEST_INFO)) expect(MAP_INFO[map].planet).toBe(planets[0]);
  expect(Object.keys(MODE_INFO).sort()).toEqual(['1flag', 'ass', 'con', 'ctf', 'eli', 'hunt', 'survival', 'xl']);
  expect(Object.keys(ERA_INFO)).toEqual(['gcw', 'cw']);
});
