import { z } from 'zod';
import {
  GR4_BLE_CLIENT_NAME, GR4_BLE_CONTROL_SERVICE, GR4_BLE_DATA_SIZE, GR4_BLE_DEVICE_NAME,
  GR4_BLE_NAME_SIZE, GR4_BLE_SHOOTING_SERVICE, GR4_BLE_SLOT_DATA, GR4_BLE_SLOT_NAMES,
  GR4_BLE_WHITE_BALANCE, bytesToHex, decodeGr4BleSlot, describeGr4BleWbByte,
  encodeGr4BleSlot, encodeGr4BleWhiteBalance, hexToBytes, verifyGr4BleReadback,
  type Gr4BleSlotNumber,
} from './ble.ts';
import type { RecipeV1 } from './recipeV1.ts';

interface Characteristic {
  readValue(): Promise<DataView>;
  writeValueWithResponse?(value: Uint8Array): Promise<void>;
  writeValue?(value: Uint8Array): Promise<void>;
}

interface Service {
  getCharacteristic(uuid: string): Promise<Characteristic>;
}

export interface Gr4Device {
  readonly id: string;
  readonly name?: string;
  readonly gatt?: {
    readonly connected: boolean;
    connect(): Promise<unknown>;
    disconnect(): void;
    getPrimaryService(uuid: string): Promise<Service>;
  };
}

export const gr4DeviceOptions = {
  filters: [{ namePrefix: 'GR_' }, { services: [GR4_BLE_SHOOTING_SERVICE] }],
  optionalServices: [GR4_BLE_SHOOTING_SERVICE, GR4_BLE_CONTROL_SERVICE],
};

const hexField = (size: number) => z.string().length(2 * size).regex(/^[0-9a-f]+$/i).transform(hexToBytes);
const BackupSchema = z.object({
  data: hexField(GR4_BLE_DATA_SIZE),
  name: hexField(GR4_BLE_NAME_SIZE),
  wb: hexField(1),
});
export type SlotBackup = z.infer<typeof BackupSchema>;
type BackupStore = Pick<Storage, 'getItem' | 'setItem'>;

function backupKey(device: Gr4Device, slot: Gr4BleSlotNumber) {
  if (!device.id) throw new Error('Cannot identify the camera for backup.');
  return `colorful.gr4.v1.${device.id}.custom${slot}`;
}

export function loadBackup(store: BackupStore, device: Gr4Device, slot: Gr4BleSlotNumber): SlotBackup | null {
  const raw = store.getItem(backupKey(device, slot));
  return raw === null ? null : BackupSchema.parse(JSON.parse(raw));
}

function serialize({ data, name, wb }: SlotBackup) {
  return JSON.stringify({ data: bytesToHex(data), name: bytesToHex(name), wb: bytesToHex(wb) });
}

async function read(characteristic: Characteristic) {
  const view = await characteristic.readValue();
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}

async function write(characteristic: Characteristic, bytes: Uint8Array) {
  if (characteristic.writeValueWithResponse) return characteristic.writeValueWithResponse(bytes);
  if (characteristic.writeValue) return characteristic.writeValue(bytes);
  throw new Error('Characteristic does not support acknowledged writes.');
}

export type SlotAction = { kind: 'write'; recipe: RecipeV1 } | { kind: 'restore'; backup: SlotBackup };

export function confirmation(slot: Gr4BleSlotNumber, action: SlotAction) {
  const caution = slot === 1 ? 'Caution! This replaces Custom 1. Double-check the slot.\n' : '';
  const target = action.kind === 'write'
    ? `Write “${action.recipe.name}” (${action.recipe.look.effect}) to Custom ${slot}?`
    : `Restore previous Custom ${slot} data and name?`;
  const wb = action.kind === 'write' ? encodeGr4BleWhiteBalance(action.recipe).wbByte : action.backup.wb[0];
  const change = wb === null
    ? 'Global white balance mode will stay unchanged.'
    : `This will also set the camera’s global white balance mode to ${describeGr4BleWbByte(wb)}.`;
  return `${caution}${target}\n${change}`;
}

export class Gr4Session {
  private locked = true;
  private constructor(readonly device: Gr4Device, private readonly shooting: Service) {}

  static async connect(device: Gr4Device) {
    if (!device.gatt) throw new Error('Camera GATT server unavailable.');
    if (!device.gatt.connected) await device.gatt.connect();
    return new Gr4Session(device, await device.gatt.getPrimaryService(GR4_BLE_SHOOTING_SERVICE));
  }

  lock() {
    this.locked = true;
  }

  async unlock(warn: (message: string) => void) {
    const gatt = this.device.gatt;
    if (!gatt?.connected) throw new Error('Reconnect the camera first.');
    try {
      const control = await gatt.getPrimaryService(GR4_BLE_CONTROL_SERVICE);
      await write(await control.getCharacteristic(GR4_BLE_DEVICE_NAME), new TextEncoder().encode(GR4_BLE_CLIENT_NAME));
    } catch {
      warn('Warning: Control Command registration unavailable. The camera may reject writes.');
    }
    this.locked = false;
  }

  async snapshot() {
    const slots = [];
    for (const slot of [1, 2, 3] as const) {
      const name = await read(await this.shooting.getCharacteristic(GR4_BLE_SLOT_NAMES[slot]));
      const data = await read(await this.shooting.getCharacteristic(GR4_BLE_SLOT_DATA[slot]));
      slots.push(decodeGr4BleSlot(slot, name, data));
    }
    const wb = await read(await this.shooting.getCharacteristic(GR4_BLE_WHITE_BALANCE));
    return { slots, wb: describeGr4BleWbByte(wb[0]) };
  }

  async apply(slot: Gr4BleSlotNumber, action: SlotAction, store: BackupStore, onBackup: (backup: SlotBackup) => void) {
    if (this.locked) throw new Error('Read-Only Lock is on.');
    this.lock();
    if (!this.device.gatt?.connected) throw new Error('Reconnect the camera first.');
    const target = action.kind === 'write' ? encodeGr4BleSlot(action.recipe) : action.backup;
    const wbByte = action.kind === 'write' ? encodeGr4BleWhiteBalance(action.recipe).wbByte : action.backup.wb[0];
    const key = backupKey(this.device, slot);
    if (action.kind === 'restore') {
      const saved = loadBackup(store, this.device, slot);
      if (!saved || serialize(saved) !== serialize(action.backup)) throw new Error('Backup changed. Reload before restoring.');
    }

    const data = await this.shooting.getCharacteristic(GR4_BLE_SLOT_DATA[slot]);
    const name = await this.shooting.getCharacteristic(GR4_BLE_SLOT_NAMES[slot]);
    const wb = await this.shooting.getCharacteristic(GR4_BLE_WHITE_BALANCE);
    const before = { data: await read(data), name: await read(name), wb: await read(wb) };
    if (before.data.length !== GR4_BLE_DATA_SIZE || before.name.length !== GR4_BLE_NAME_SIZE || before.wb.length !== 1) {
      throw new Error('Incomplete camera backup. No slot changes made.');
    }
    // Keep the original restore target available even if restoring it is interrupted.
    store.setItem(action.kind === 'write' ? key : `${key}.beforeRestore`, serialize(before));
    if (action.kind === 'write') onBackup(before);
    await write(data, target.data);
    await write(name, target.name);
    if (wbByte !== null) await write(wb, Uint8Array.of(wbByte));

    const check = async (characteristic: Characteristic, expected: Uint8Array) => {
      try {
        return verifyGr4BleReadback(expected, await read(characteristic)).ok ? 'pass' : 'mismatch';
      } catch {
        return 'read failed';
      }
    };
    const fields = {
      data: await check(data, target.data),
      name: await check(name, target.name),
      wb: await check(wb, wbByte === null ? before.wb : Uint8Array.of(wbByte)),
    };
    const verified = Object.values(fields).every(status => status === 'pass');
    if (action.kind === 'restore' && verified) {
      store.setItem(key, serialize(before));
      onBackup(before);
    }
    return { verified, fields, wbWritten: wbByte !== null };
  }
}
