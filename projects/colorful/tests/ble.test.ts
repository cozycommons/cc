import { describe, expect, it } from 'vitest';
import {
  GR4_BLE_DATA_SIZE,
  GR4_BLE_DEVICE_NAME,
  GR4_BLE_NAME_SIZE,
  GR4_BLE_SHOOTING_SERVICE,
  GR4_BLE_SLOT_DATA,
  GR4_BLE_SLOT_NAMES,
  GR4_BLE_WHITE_BALANCE,
  decodeGr4BleName,
  decodeGr4BleSlot,
  encodeGr4BleName,
  encodeGr4BleSlot,
  encodeGr4BleWhiteBalance,
  verifyGr4BleReadback,
} from '../src/core/ble.ts';
import { RecipeV1Schema, STARTER_RECIPES } from '../src/core/recipeV1.ts';

describe('GR IV Web-BLE 56-byte slot encoder & decoder', () => {
  it('exposes exact GR IV BLE service and characteristic UUIDs', () => {
    expect(GR4_BLE_SHOOTING_SERVICE).toBe('9f00f387-8345-4bbc-8b92-b87b52e3091a');
    expect(GR4_BLE_WHITE_BALANCE).toBe('2361f4ff-2c7e-4fc5-876b-f9b0efbc06fd');
    expect(GR4_BLE_DEVICE_NAME).toBe('fe3a32f8-a189-42de-a391-bc81ae4daa76');
    expect(Object.keys(GR4_BLE_SLOT_NAMES)).toEqual(['1', '2', '3']);
    expect(Object.keys(GR4_BLE_SLOT_DATA)).toEqual(['1', '2', '3']);
  });

  it('encodes 56-byte Positive Film slot blob with sorted pairs and signed int8 values, and round-trips', () => {
    const recipe = RecipeV1Schema.parse({
      ...STARTER_RECIPES[0],
      name: 'Slide Daylight',
      look: {
        ...STARTER_RECIPES[0].look,
        effect: 'Positive Film',
        saturation: 2,
        contrastHighlight: -2,
        sharpness: -1,
        clarity: -3,
        grain: 'Medium',
      },
      wb: { mode: 'Daylight', kelvin: null, shift: { a: 2, g: -1 } },
    });

    const encoded = encodeGr4BleSlot(recipe);
    expect(encoded.data.length).toBe(GR4_BLE_DATA_SIZE);
    expect(encoded.name.length).toBe(GR4_BLE_NAME_SIZE);
    // Header: 01 00 <look_id=6> <count=12>
    expect(encoded.data[0]).toBe(1);
    expect(encoded.data[1]).toBe(0);
    expect(encoded.data[2]).toBe(6);
    expect(encoded.data[3]).toBe(12);

    const decoded = decodeGr4BleSlot(3, encoded.name, encoded.data);
    expect(decoded.number).toBe(3);
    expect(decoded.name).toBe('Slide Daylight');
    expect(decoded.look).toBe('Positive Film');
    expect(decoded.params[0]).toBe(2); // saturation
    expect(decoded.params[4]).toBe(-2); // contrastHighlight (signed int8)
    expect(decoded.params[6]).toBe(-1); // sharpness
    expect(decoded.params[20]).toBe(-3); // clarity
    expect(decoded.params[21]).toBe(1); // grain on
    expect(decoded.params[22]).toBe(1); // grain size medium
    expect(decoded.params[23]).toBe(1); // grain strength medium

    const verified = verifyGr4BleReadback(encoded.data, new Uint8Array(encoded.data));
    expect(verified.ok).toBe(true);
    expect(verifyGr4BleReadback(encoded.data, encoded.data.slice(0, -1)).ok).toBe(false);

    const tampered = new Uint8Array(encoded.data);
    tampered[5] = 0x7f;
    expect(verifyGr4BleReadback(encoded.data, tampered).ok).toBe(false);
  });

  it('encodes 32-byte NUL-padded ASCII names and builds WB mode + manual shift cheat steps', () => {
    const nameBytes = encodeGr4BleName('Café Positive — Very Long Recipe Name Exceeding 32');
    expect(nameBytes.length).toBe(32);
    expect(nameBytes[31]).toBe(0);
    const decoded = decodeGr4BleName(nameBytes);
    expect(decoded.length).toBeLessThanOrEqual(31);
    expect(decoded).toContain('Caf');

    const plan = encodeGr4BleWhiteBalance(STARTER_RECIPES[0]);
    expect(plan.wbByte).toBe(1); // Daylight
    expect(plan.manualSteps.some((s) => s.includes('A2 / G1'))).toBe(true);

    // Rejects non-GR IV recipes
    expect(() => encodeGr4BleSlot(STARTER_RECIPES[2])).toThrow(/Ricoh GR IV/);
  });
});
