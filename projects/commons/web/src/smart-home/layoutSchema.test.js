import { describe, expect, it } from 'vitest';
import {
  buildAgentImportPrompt,
  furnitureDimensions,
  hydrateEditableLayout,
  normalizeLayoutInput,
  remapDevicesToLayout,
} from './layoutSchema.js';

describe('layoutSchema', () => {
  it('normalizes v2 layouts with rooms, windows, furniture, and device pins', () => {
    const { layout, devicePins } = normalizeLayoutInput({
      version: 2,
      rooms: [
        { id: 'bedroom', name: 'Bedroom', x: 0, y: 0, w: 33, h: 68, windows: ['north', 'invalid'] },
        { id: 'living_room', name: 'Living Room', x: 33, y: 0, w: 36, h: 68, windows: ['north'] },
      ],
      furniture: [
        { id: 'bed-1', type: 'bed', room: 'bedroom', x: 5, y: 14, w: 20, h: 28, rotation: 90 },
        { id: 'bad-1', type: 'spaceship', x: 1, y: 1, w: 5, h: 5 },
      ],
      device_pins: {
        'switch.office_light': { x_pct: 42, y_pct: 36 },
      },
    });

    expect(layout.version).toBe(2);
    expect(layout.rooms[0].windows).toEqual(['north']);
    expect(layout.furniture).toHaveLength(1);
    expect(furnitureDimensions(layout.furniture[0])).toEqual({ w: 28, h: 20 });
    expect(devicePins).toEqual({ 'switch.office_light': { x_pct: 42, y_pct: 36 } });
  });

  it('hydrates v1 layouts with default furniture and remaps devices into custom room geometry', () => {
    const v1 = {
      rooms: [
        { id: 'bedroom', name: 'Bedroom', x: 0, y: 0, w: 35, h: 70 },
        { id: 'living_room', name: 'Living Room', x: 35, y: 0, w: 40, h: 70 },
      ],
    };
    const hydrated = hydrateEditableLayout(v1);
    expect(hydrated.furniture.length).toBeGreaterThan(2);
    expect(hydrated.rooms[0].windows).toEqual(['north']);

    const remapped = remapDevicesToLayout(
      [
        { entity_id: 'light.bed', room: 'bedroom', x_pct: 80, y_pct: 30 },
        { entity_id: 'switch.office', room: 'living_room', x_pct: 10, y_pct: 30 },
      ],
      hydrated,
      { 'switch.office': { x_pct: 40, y_pct: 25 } },
    );
    expect(remapped[0].x_pct).toBeLessThan(35);
    expect(remapped[1]).toMatchObject({ room: 'living_room', x_pct: 40, y_pct: 25 });
  });

  it('generates a complete agent floor-plan import prompt', () => {
    const prompt = buildAgentImportPrompt();
    expect(prompt).toContain('version": 2');
    expect(prompt).toContain('import_smart_home_layout');
    expect(prompt).toContain('island');
  });
});
