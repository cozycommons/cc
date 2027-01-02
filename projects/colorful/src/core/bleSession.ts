import { z } from 'zod';
import {
  GR4_BLE_CLIENT_NAME, GR4_BLE_CONTROL_SERVICE, GR4_BLE_DATA_SIZE, GR4_BLE_DEVICE_NAME,
  GR4_BLE_NAME_SIZE, GR4_BLE_SHOOTING_SERVICE, GR4_BLE_SLOT_DATA, GR4_BLE_SLOT_NAMES,
  GR4_BLE_WHITE_BALANCE, bytesToHex, decodeGr4BleSlot, describeGr4BleWbByte,
  encodeGr4BleSlot, encodeGr4BleWhiteBalance, hexToBytes, verifyGr4BleReadback,
  type DecodedGr4BleSlot, type Gr4BleSlotNumber,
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
  addEventListener?(type: 'gattserverdisconnected', listener: () => void): void;
  removeEventListener?(type: 'gattserverdisconnected', listener: () => void): void;
}

export const gr4DeviceOptions = {
  filters: [{ namePrefix: 'GR_' }, { services: [GR4_BLE_SHOOTING_SERVICE] }],
  optionalServices: [GR4_BLE_SHOOTING_SERVICE, GR4_BLE_CONTROL_SERVICE],
};

const HISTORY_KEY = 'colorful.gr4.backups.v2';
const MAX_BACKUPS = 48;

const hexField = (size: number) => z.string().length(2 * size).regex(/^[0-9a-f]+$/i).transform(hexToBytes);
const LegacyBackupSchema = z.object({
  data: hexField(GR4_BLE_DATA_SIZE),
  name: hexField(GR4_BLE_NAME_SIZE),
  wb: hexField(1),
});
const BackupRecordSchema = LegacyBackupSchema.extend({
  id: z.string().min(1),
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  savedAt: z.string().min(1),
  pending: z.boolean().optional(),
  duringRetry: z.boolean().optional(),
});

export type SlotBackup = z.infer<typeof LegacyBackupSchema>;
export type SlotBackupRecord = z.infer<typeof BackupRecordSchema>;
export interface SlotBackupListing {
  readonly matched: readonly SlotBackupRecord[];
  readonly otherDevice: readonly SlotBackupRecord[];
}
export interface CameraBackupBundleSlot {
  readonly slot: Gr4BleSlotNumber;
  readonly name: string;
  readonly look: string;
  readonly lookId: number;
  readonly nameHex: string;
  readonly dataHex: string;
  readonly wbHex: string;
  readonly params: Readonly<Record<number, number>>;
}
export interface CameraBackupBundleV1 {
  readonly schemaVersion: 1;
  readonly camera: 'ricoh-gr4';
  readonly deviceId: string;
  readonly deviceName: string;
  readonly capturedAt: string;
  readonly wbByte: number;
  readonly wbLabel: string;
  readonly slots: readonly CameraBackupBundleSlot[];
}
export interface AllSlotsBackupResult {
  readonly records: readonly SlotBackupRecord[];
  readonly slots: readonly DecodedGr4BleSlot[];
  readonly wb: string;
  readonly savedAt: string;
  readonly addedCount: number;
  readonly bundle: CameraBackupBundleV1;
}
type BackupStore = Pick<Storage, 'getItem' | 'setItem'>;

function legacyKey(device: Gr4Device, slot: Gr4BleSlotNumber) {
  if (!device.id) throw new Error('Cannot identify the camera for backup.');
  return `colorful.gr4.v1.${device.id}.custom${slot}`;
}

function bytesFingerprint(backup: SlotBackup): string {
  return `${bytesToHex(backup.data)}:${bytesToHex(backup.name)}:${bytesToHex(backup.wb)}`;
}

function serializeRecord(record: SlotBackupRecord) {
  return {
    id: record.id,
    slot: record.slot,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    savedAt: record.savedAt,
    pending: record.pending ?? false,
    duringRetry: record.duringRetry ?? false,
    data: bytesToHex(record.data),
    name: bytesToHex(record.name),
    wb: bytesToHex(record.wb),
  };
}

function readHistory(store: BackupStore): { readonly records: SlotBackupRecord[]; readonly rawCorrupt: string | null } {
  const raw = store.getItem(HISTORY_KEY);
  if (raw === null) return { records: [], rawCorrupt: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { records: [], rawCorrupt: raw };
    const records: SlotBackupRecord[] = [];
    let hadCorrupt = false;
    for (const item of parsed) {
      const checked = BackupRecordSchema.safeParse(item);
      if (checked.success) records.push(checked.data);
      else hadCorrupt = true;
    }
    return { records, rawCorrupt: hadCorrupt ? raw : null };
  } catch {
    return { records: [], rawCorrupt: raw };
  }
}

function writeHistory(
  store: BackupStore,
  records: readonly SlotBackupRecord[],
  rawCorrupt: string | null = null,
  protectedIds?: ReadonlySet<string>,
): void {
  if (rawCorrupt !== null && store.getItem(`${HISTORY_KEY}.corrupt`) === null) {
    store.setItem(`${HISTORY_KEY}.corrupt`, rawCorrupt);
  }
  const pruned = pruneHistory(records, protectedIds);
  store.setItem(HISTORY_KEY, JSON.stringify(pruned.map(serializeRecord)));
}

function pruneHistory(
  records: readonly SlotBackupRecord[],
  protectedIds?: ReadonlySet<string>,
): SlotBackupRecord[] {
  if (records.length <= MAX_BACKUPS) return [...records];
  const keep = new Set<string>();
  // 0. Always preserve explicitly protected IDs (e.g. all 3 slots from an active capture).
  if (protectedIds) {
    for (const record of records) {
      if (protectedIds.has(record.id)) keep.add(record.id);
    }
  }
  // 1. Always preserve the newest backups unconditionally so a fresh write is never evicted.
  const recentReserve = Math.min(16, records.length);
  for (let i = records.length - recentReserve; i < records.length; i += 1) {
    keep.add(records[i].id);
  }
  // 2. Always preserve any pending pre-failure backup.
  for (const record of records) {
    if (record.pending) keep.add(record.id);
  }
  // 3. Always preserve the earliest original backup per slot (1, 2, 3).
  const seenSlots = new Set<Gr4BleSlotNumber>();
  for (const record of records) {
    if (!seenSlots.has(record.slot)) {
      seenSlots.add(record.slot);
      keep.add(record.id);
    }
  }
  // 4. Preserve earliest backup per (deviceId, slot) for the most recent devices while under cap.
  const earliestByDeviceSlot = new Map<string, SlotBackupRecord>();
  for (const record of records) {
    const key = `${record.deviceId}:${record.slot}`;
    if (!earliestByDeviceSlot.has(key)) earliestByDeviceSlot.set(key, record);
  }
  const earliestOrdered = [...earliestByDeviceSlot.values()].reverse();
  for (const record of earliestOrdered) {
    if (keep.size >= MAX_BACKUPS) break;
    keep.add(record.id);
  }
  // 5. Fill any remaining budget with the newest records.
  for (let i = records.length - 1; i >= 0 && keep.size < MAX_BACKUPS; i -= 1) {
    keep.add(records[i].id);
  }
  return records.filter(record => keep.has(record.id));
}

function readLegacyBackup(store: BackupStore, device: Gr4Device, slot: Gr4BleSlotNumber): SlotBackupRecord | null {
  const raw = store.getItem(legacyKey(device, slot));
  if (raw === null) return null;
  try {
    const parsed = LegacyBackupSchema.parse(JSON.parse(raw));
    return {
      id: `legacy-${device.id}-${slot}`,
      slot,
      deviceId: device.id,
      deviceName: device.name || 'Ricoh GR IV',
      savedAt: 'Legacy backup',
      pending: false,
      ...parsed,
    };
  } catch {
    return null;
  }
}

export function listBackups(store: BackupStore, device: Gr4Device, slot: Gr4BleSlotNumber): SlotBackupListing {
  if (!device.id) throw new Error('Cannot identify the camera for backup.');
  const history = readHistory(store).records.filter(record => record.slot === slot);
  const matched: SlotBackupRecord[] = [];
  const otherDevice: SlotBackupRecord[] = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const record = history[i];
    if (record.deviceId === device.id) matched.push(record);
    else otherDevice.push(record);
  }
  const legacy = readLegacyBackup(store, device, slot);
  if (legacy && !matched.some(item => bytesFingerprint(item) === bytesFingerprint(legacy))) {
    matched.push(legacy);
  }
  return { matched, otherDevice };
}

export function loadBackup(store: BackupStore, device: Gr4Device, slot: Gr4BleSlotNumber): SlotBackupRecord | null {
  const { matched } = listBackups(store, device, slot);
  const pending = matched.find(record => record.pending);
  if (pending) return pending;
  const clean = matched.find(record => !record.duringRetry);
  return clean ?? matched[0] ?? null;
}

export function describeBackup(slot: Gr4BleSlotNumber, backup: SlotBackup): {
  readonly slotName: string;
  readonly lookName: string;
  readonly wbLabel: string;
} {
  try {
    const decoded = decodeGr4BleSlot(slot, backup.name, backup.data);
    return {
      slotName: decoded.name || '(unnamed)',
      lookName: decoded.look,
      wbLabel: describeGr4BleWbByte(backup.wb[0]),
    };
  } catch {
    return {
      slotName: '(raw bytes)',
      lookName: 'Unknown look',
      wbLabel: describeGr4BleWbByte(backup.wb[0]),
    };
  }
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

export type SlotAction =
  | { readonly kind: 'write'; readonly recipe: RecipeV1 }
  | { readonly kind: 'restore'; readonly backup: SlotBackup; readonly fromOtherDevice?: boolean; readonly deviceName?: string; readonly savedAt?: string };

export function confirmation(slot: Gr4BleSlotNumber, action: SlotAction) {
  const caution = slot === 1 ? 'Caution! This replaces Custom 1. Double-check the slot.\n' : '';
  if (action.kind === 'write') {
    const wb = encodeGr4BleWhiteBalance(action.recipe).wbByte;
    const change = wb === null
      ? 'Global white balance mode will stay unchanged.'
      : `This will also set the camera’s global white balance mode to ${describeGr4BleWbByte(wb)}.`;
    return `${caution}Write “${action.recipe.name}” (${action.recipe.look.effect}) to Custom ${slot}?\n${change}`;
  }
  const summary = describeBackup(slot, action.backup);
  const crossSession = action.fromOtherDevice
    ? `\nNote: This backup was saved under a different browser session ID (${action.deviceName || 'Ricoh GR IV'}, ${action.savedAt || 'earlier session'}).`
    : '';
  return `${caution}Restore Custom ${slot} to “${summary.slotName}” (${summary.lookName})?${crossSession}\nThis will also set the camera’s global white balance mode to ${summary.wbLabel}.`;
}

export class Gr4Session {
  private locked = true;
  private invalidated = false;
  private hasDisconnectListener = false;
  private readonly onGattDisconnected: () => void;

  private constructor(
    readonly device: Gr4Device,
    private readonly shooting: Service,
    private readonly onDisconnected?: () => void,
  ) {
    this.onGattDisconnected = () => {
      this.invalidate();
      this.onDisconnected?.();
    };
    if (device.addEventListener) {
      device.addEventListener('gattserverdisconnected', this.onGattDisconnected);
      this.hasDisconnectListener = true;
    }
  }

  static async connect(device: Gr4Device, onDisconnected?: () => void) {
    if (!device.gatt) throw new Error('Camera GATT server unavailable.');
    if (!device.gatt.connected) await device.gatt.connect();
    return new Gr4Session(
      device,
      await device.gatt.getPrimaryService(GR4_BLE_SHOOTING_SERVICE),
      onDisconnected,
    );
  }

  invalidate() {
    if (this.invalidated) return;
    this.invalidated = true;
    this.locked = true;
    if (this.hasDisconnectListener) {
      this.hasDisconnectListener = false;
      this.device.removeEventListener?.('gattserverdisconnected', this.onGattDisconnected);
    }
  }

  isInvalidated(): boolean {
    return this.invalidated;
  }

  private assertActive() {
    if (this.invalidated || !this.device.gatt?.connected) {
      throw new Error('Reconnect the camera first.');
    }
  }

  lock() {
    this.locked = true;
  }

  async unlock(warn: (message: string) => void) {
    this.assertActive();
    const gatt = this.device.gatt;
    if (!gatt) throw new Error('Reconnect the camera first.');
    try {
      const control = await gatt.getPrimaryService(GR4_BLE_CONTROL_SERVICE);
      this.assertActive();
      const deviceNameChar = await control.getCharacteristic(GR4_BLE_DEVICE_NAME);
      this.assertActive();
      await write(deviceNameChar, new TextEncoder().encode(GR4_BLE_CLIENT_NAME));
    } catch (error) {
      if (this.invalidated || !gatt.connected) throw error;
      warn('Warning: Control Command registration unavailable. The camera may reject writes.');
    }
    this.assertActive();
    this.locked = false;
  }

  async snapshot() {
    this.assertActive();
    const slots = [];
    for (const slot of [1, 2, 3] as const) {
      this.assertActive();
      const name = await read(await this.shooting.getCharacteristic(GR4_BLE_SLOT_NAMES[slot]));
      this.assertActive();
      const data = await read(await this.shooting.getCharacteristic(GR4_BLE_SLOT_DATA[slot]));
      slots.push(decodeGr4BleSlot(slot, name, data));
    }
    this.assertActive();
    const wb = await read(await this.shooting.getCharacteristic(GR4_BLE_WHITE_BALANCE));
    this.assertActive();
    return { slots, wb: describeGr4BleWbByte(wb[0]) };
  }

  /**
   * Read all 3 Custom slots and global WB in a single strictly read-only GATT pass
   * (zero writes; works while Read-Only Lock is ON) and atomically persist them into
   * append-only browser backup history plus a portable JSON bundle.
   */
  async captureAllSlotBackups(store: BackupStore): Promise<AllSlotsBackupResult> {
    this.assertActive();
    if (!this.device.id) throw new Error('Cannot identify the camera for backup.');

    const rawSlots: {
      readonly slot: Gr4BleSlotNumber;
      readonly name: Uint8Array;
      readonly data: Uint8Array;
    }[] = [];
    for (const slot of [1, 2, 3] as const) {
      this.assertActive();
      const nameChar = await this.shooting.getCharacteristic(GR4_BLE_SLOT_NAMES[slot]);
      this.assertActive();
      const name = await read(nameChar);
      this.assertActive();
      const dataChar = await this.shooting.getCharacteristic(GR4_BLE_SLOT_DATA[slot]);
      this.assertActive();
      const data = await read(dataChar);
      rawSlots.push({ slot, name, data });
    }
    this.assertActive();
    const wbChar = await this.shooting.getCharacteristic(GR4_BLE_WHITE_BALANCE);
    this.assertActive();
    const wb = await read(wbChar);
    this.assertActive();

    if (
      wb.length !== 1 ||
      rawSlots.some(item => item.data.length !== GR4_BLE_DATA_SIZE || item.name.length !== GR4_BLE_NAME_SIZE)
    ) {
      throw new Error('Incomplete camera snapshot. No backups were saved.');
    }

    const decodedSlots: DecodedGr4BleSlot[] = rawSlots.map(item =>
      decodeGr4BleSlot(item.slot, item.name, item.data),
    );
    const savedAt = new Date().toISOString();
    const deviceName = this.device.name || 'Ricoh GR IV';
    const wbLabel = describeGr4BleWbByte(wb[0]);

    const { records: history, rawCorrupt } = readHistory(store);
    const nextHistory = [...history];
    const records: SlotBackupRecord[] = [];
    let addedCount = 0;

    for (const item of rawSlots) {
      const candidate: SlotBackup = { data: item.data, name: item.name, wb };
      const fp = bytesFingerprint(candidate);
      let latestForDeviceSlot: SlotBackupRecord | undefined;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const existing = history[i];
        if (existing.deviceId === this.device.id && existing.slot === item.slot) {
          latestForDeviceSlot = existing;
          break;
        }
      }
      if (latestForDeviceSlot && bytesFingerprint(latestForDeviceSlot) === fp) {
        records.push(latestForDeviceSlot);
      } else {
        const hasPendingForSlot = history.some(
          existing => existing.deviceId === this.device.id && existing.slot === item.slot && existing.pending,
        );
        const record: SlotBackupRecord = {
          id: crypto.randomUUID(),
          slot: item.slot,
          deviceId: this.device.id,
          deviceName,
          savedAt,
          pending: false,
          duringRetry: hasPendingForSlot,
          data: item.data.slice(),
          name: item.name.slice(),
          wb: wb.slice(),
        };
        nextHistory.push(record);
        records.push(record);
        addedCount += 1;
      }
    }

    if (addedCount > 0) {
      const protectedIds = new Set(records.map(record => record.id));
      writeHistory(store, nextHistory, rawCorrupt, protectedIds);
    }

    const bundle: CameraBackupBundleV1 = {
      schemaVersion: 1,
      camera: 'ricoh-gr4',
      deviceId: this.device.id,
      deviceName,
      capturedAt: savedAt,
      wbByte: wb[0],
      wbLabel,
      slots: rawSlots.map((item, idx) => {
        const decoded = decodedSlots[idx];
        return {
          slot: item.slot,
          name: decoded.name,
          look: decoded.look,
          lookId: decoded.lookId,
          nameHex: bytesToHex(item.name),
          dataHex: bytesToHex(item.data),
          wbHex: bytesToHex(wb),
          params: decoded.params,
        };
      }),
    };

    return { records, slots: decodedSlots, wb: wbLabel, savedAt, addedCount, bundle };
  }

  async apply(
    slot: Gr4BleSlotNumber,
    action: SlotAction,
    store: BackupStore,
    onBackup: (backup: SlotBackupRecord) => void,
  ) {
    if (this.locked) throw new Error('Read-Only Lock is on.');
    this.lock();
    this.assertActive();
    if (!this.device.id) throw new Error('Cannot identify the camera for backup.');

    const target = action.kind === 'write' ? encodeGr4BleSlot(action.recipe) : action.backup;
    const wbByte = action.kind === 'write' ? encodeGr4BleWhiteBalance(action.recipe).wbByte : action.backup.wb[0];

    const listing = listBackups(store, this.device, slot);
    if (action.kind === 'restore') {
      const targetFp = bytesFingerprint(action.backup);
      const exists = [...listing.matched, ...listing.otherDevice].some(item => bytesFingerprint(item) === targetFp);
      if (!exists) throw new Error('Backup not found in browser storage. Reload before restoring.');
    }

    this.assertActive();
    const data = await this.shooting.getCharacteristic(GR4_BLE_SLOT_DATA[slot]);
    const name = await this.shooting.getCharacteristic(GR4_BLE_SLOT_NAMES[slot]);
    const wb = await this.shooting.getCharacteristic(GR4_BLE_WHITE_BALANCE);
    const before = { data: await read(data), name: await read(name), wb: await read(wb) };
    // Re-check session validity after async pre-write reads before mutating backups or writing GATT.
    this.assertActive();
    if (before.data.length !== GR4_BLE_DATA_SIZE || before.name.length !== GR4_BLE_NAME_SIZE || before.wb.length !== 1) {
      throw new Error('Incomplete camera backup. No slot changes made.');
    }

    let warning: string | undefined;
    const { records: history, rawCorrupt } = readHistory(store);
    const pendingMatch = history.find(item => item.deviceId === this.device.id && item.slot === slot && item.pending);
    const beforeFp = bytesFingerprint(before);

    if (action.kind === 'write') {
      const existingSame = pendingMatch && history.find(
        item => item.deviceId === this.device.id && item.slot === slot && bytesFingerprint(item) === beforeFp,
      );
      if (existingSame) {
        onBackup(pendingMatch);
      } else {
        const record: SlotBackupRecord = {
          id: crypto.randomUUID(),
          slot,
          deviceId: this.device.id,
          deviceName: this.device.name || 'Ricoh GR IV',
          savedAt: new Date().toISOString(),
          pending: !pendingMatch,
          duringRetry: Boolean(pendingMatch),
          ...before,
        };
        // Always fail closed if appending the pre-write snapshot fails, even during a retry.
        writeHistory(store, [...history, record], rawCorrupt);
        onBackup(pendingMatch ?? record);
      }
    } else {
      // Save pre-restore state into append-only history without blocking restore if storage is full.
      const alreadySaved = history.some(item => item.slot === slot && bytesFingerprint(item) === beforeFp);
      if (!alreadySaved) {
        const preRestoreRecord: SlotBackupRecord = {
          id: crypto.randomUUID(),
          slot,
          deviceId: this.device.id,
          deviceName: this.device.name || 'Ricoh GR IV',
          savedAt: new Date().toISOString(),
          pending: false,
          duringRetry: false,
          ...before,
        };
        try {
          writeHistory(store, [...history, preRestoreRecord], rawCorrupt);
        } catch {
          warning = 'Storage full: could not save pre-restore snapshot, but restore proceeded.';
        }
      }
    }

    this.assertActive();
    await write(data, target.data);
    this.assertActive();
    await write(name, target.name);
    if (wbByte !== null) {
      this.assertActive();
      await write(wb, Uint8Array.of(wbByte));
    }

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

    if (verified && !this.invalidated) {
      try {
        const latest = readHistory(store);
        const cleared = latest.records.map(item => (
          item.deviceId === this.device.id && item.slot === slot && item.pending
            ? { ...item, pending: false }
            : item
        ));
        writeHistory(store, cleared, latest.rawCorrupt);
      } catch {
        warning = warning ?? 'Camera verified, but browser storage could not update backup metadata.';
      }
    }

    return warning ? { verified, fields, wbWritten: wbByte !== null, warning } : { verified, fields, wbWritten: wbByte !== null };
  }
}
