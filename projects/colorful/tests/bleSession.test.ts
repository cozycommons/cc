import { describe, expect, it, vi } from 'vitest';
import {
  GR4_BLE_CLIENT_NAME, GR4_BLE_CONTROL_SERVICE, GR4_BLE_DEVICE_NAME, GR4_BLE_SHOOTING_SERVICE,
  GR4_BLE_SLOT_DATA, GR4_BLE_SLOT_NAMES, GR4_BLE_WHITE_BALANCE, encodeGr4BleSlot,
} from '../src/core/ble.ts';
import {
  Gr4Session, confirmation, gr4DeviceOptions, listBackups, loadBackup, type Gr4Device,
} from '../src/core/bleSession.ts';
import { STARTER_RECIPES } from '../src/core/recipeV1.ts';

const control = '0f291746-0c80-4726-87a7-3c501fd3b4b6';
const recipe = STARTER_RECIPES[0];
const action = { kind: 'write', recipe } as const;
const pass = { data: 'pass', name: 'pass', wb: 'pass' };

async function simulate(hasControl = true) {
  const values = new Map<string, Uint8Array>([[GR4_BLE_WHITE_BALANCE, Uint8Array.of(0xfe)]]);
  for (const slot of [1, 2, 3] as const) {
    const data = new Uint8Array(56);
    data.set([1, 0, slot, 0]);
    data[55] = 255;
    const name = new Uint8Array(32);
    name.set([65, 0, 128, slot]);
    values.set(GR4_BLE_SLOT_DATA[slot], data);
    values.set(GR4_BLE_SLOT_NAMES[slot], name);
  }
  const writes: string[] = [];
  const faults = new Set<string>();
  const failWrites = new Set<string>();
  const failReadback = new Set<string>();
  let connected = false;
  const device: Gr4Device = {
    id: 'simulated',
    gatt: {
      get connected() { return connected; },
      async connect() { connected = true; },
      disconnect() { connected = false; },
      async getPrimaryService(service) {
        if (service !== GR4_BLE_SHOOTING_SERVICE && !(hasControl && service === control)) throw Error('Absent');
        return {
          async getCharacteristic(uuid) {
            if (service === control ? uuid !== GR4_BLE_DEVICE_NAME : !values.has(uuid)) throw Error('Wrong service');
            return {
              async readValue() {
                if (failReadback.has(uuid) && writes.includes(uuid)) throw Error('Read failed');
                const stored = values.get(uuid);
                if (!stored) throw Error('No stored value');
                const bytes = stored.slice();
                if (faults.has(uuid) && writes.includes(uuid)) bytes[bytes.length - 1] ^= 1;
                const buffer = new Uint8Array(bytes.length + 4);
                buffer.set(bytes, 2);
                return new DataView(buffer.buffer, 2, bytes.length);
              },
              async writeValueWithResponse(bytes) {
                if (failWrites.has(uuid)) throw Error('Write interrupted');
                writes.push(uuid);
                values.set(uuid, bytes.slice());
              },
            };
          },
        };
      },
    },
  };
  const saved = new Map<string, string>();
  const store = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
  };
  return { device, store, values, writes, faults, failWrites, failReadback, session: await Gr4Session.connect(device) };
}

describe('simulated GR IV GATT', () => {
  it('requires explicit unlock even for registration and registers on Control Command only', async () => {
    const { session, store, writes, values } = await simulate();
    expect(gr4DeviceOptions.optionalServices).toEqual([GR4_BLE_SHOOTING_SERVICE, control]);
    expect((await session.snapshot()).slots).toHaveLength(3);
    await expect(session.apply(1, action, store, vi.fn())).rejects.toThrow(/Lock/);
    expect(writes).toEqual([]);
    await session.unlock(vi.fn());
    expect(writes).toEqual([GR4_BLE_DEVICE_NAME]);
    expect(new TextDecoder().decode(values.get(GR4_BLE_DEVICE_NAME))).toBe(GR4_BLE_CLIENT_NAME);
  });

  it('warns when Control Command is absent and leaves shooting available', async () => {
    const { session, store } = await simulate(false);
    const warn = vi.fn();
    await session.unlock(warn);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Warning'));
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);
  });

  it.each([1, 2, 3] as const)('backs up and restores Custom %i verbatim across sessions', async slot => {
    const { session, store, device, writes, values } = await simulate();
    const data = GR4_BLE_SLOT_DATA[slot];
    const name = GR4_BLE_SLOT_NAMES[slot];
    const wb = GR4_BLE_WHITE_BALANCE;
    const original = { data: values.get(data), name: values.get(name), wb: values.get(wb) };
    const encoded = encodeGr4BleSlot(recipe);
    await session.unlock(vi.fn());
    const beforeWrite = vi.fn();
    const report = await session.apply(slot, action, store, beforeWrite);
    expect(beforeWrite).toHaveBeenCalledWith(expect.objectContaining(original));
    expect(report).toEqual({ verified: true, fields: pass, wbWritten: true });
    expect(writes).toEqual([GR4_BLE_DEVICE_NAME, data, name, wb]);
    expect(values.get(data)).toEqual(encoded.data);
    expect(values.get(name)).toEqual(encoded.name);
    expect(values.get(wb)).toEqual(Uint8Array.of(1));
    const backup = loadBackup(store, device, slot);
    expect(backup).toMatchObject(original);
    expect(loadBackup(store, { ...device, id: 'another' }, slot)).toBeNull();
    if (!backup) throw Error('Missing backup');
    const restore = { kind: 'restore', backup } as const;
    await expect(session.apply(slot, restore, store, vi.fn())).rejects.toThrow(/Lock/);
    const next = await Gr4Session.connect(device);
    await next.unlock(vi.fn());
    expect(await next.apply(slot, restore, store, vi.fn())).toEqual({ verified: true, fields: pass, wbWritten: true });
    expect(loadBackup(store, device, slot)).toMatchObject({ data: encoded.data, name: encoded.name, wb: Uint8Array.of(1) });
    expect({ data: values.get(data), name: values.get(name), wb: values.get(wb) }).toEqual(original);
  });

  it.each([['data', GR4_BLE_SLOT_DATA[2]], ['name', GR4_BLE_SLOT_NAMES[2]], ['wb', GR4_BLE_WHITE_BALANCE]])(
    'reports even a last-byte %s mismatch on write and restore', async (field, uuid) => {
      const { session, store, device, faults } = await simulate();
      faults.add(uuid);
      await session.unlock(vi.fn());
      const expected = { verified: false, fields: { ...pass, [field]: 'mismatch' } };
      expect(await session.apply(2, action, store, vi.fn())).toMatchObject(expected);
      const backup = loadBackup(store, device, 2);
      if (!backup) throw new Error('Missing backup');
      await session.unlock(vi.fn());
      expect(await session.apply(2, { kind: 'restore', backup }, store, vi.fn())).toMatchObject(expected);
      expect(loadBackup(store, device, 2)).toMatchObject({ data: backup.data, name: backup.name, wb: backup.wb });
    },
  );

  it('fails closed on a short backup or unavailable storage', async () => {
    const { session, store, writes, values } = await simulate();
    await session.unlock(vi.fn());
    await expect(session.apply(1, action, { ...store, setItem() { throw Error('Quota'); } }, vi.fn())).rejects.toThrow('Quota');
    values.set(GR4_BLE_SLOT_NAMES[1], new Uint8Array(31));
    await session.unlock(vi.fn());
    await expect(session.apply(1, action, store, vi.fn())).rejects.toThrow(/Incomplete/);
    expect(writes).toEqual([GR4_BLE_DEVICE_NAME, GR4_BLE_DEVICE_NAME]);
  });

  it('durably captures all fields before a partial write and keeps the restore target after interruption', async () => {
    const { session, store, device, values, failWrites } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[1])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[1])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    failWrites.add(GR4_BLE_SLOT_NAMES[1]);
    await session.unlock(vi.fn());
    const onBackup = vi.fn(() => {
      expect(loadBackup(store, device, 1)).toMatchObject(original);
      expect(values.get(GR4_BLE_SLOT_DATA[1])).toEqual(original.data);
    });
    await expect(session.apply(1, action, store, onBackup)).rejects.toThrow('Write interrupted');
    expect(onBackup).toHaveBeenCalledOnce();
    expect(values.get(GR4_BLE_SLOT_DATA[1])).toEqual(encodeGr4BleSlot(recipe).data);
    const backup = loadBackup(store, device, 1);
    if (!backup) throw new Error('Missing backup');
    await session.unlock(vi.fn());
    await expect(session.apply(1, { kind: 'restore', backup }, store, vi.fn())).rejects.toThrow('Write interrupted');
    expect(loadBackup(store, device, 1)).toMatchObject(original);
    failWrites.clear();
    await session.unlock(vi.fn());
    expect((await session.apply(1, { kind: 'restore', backup }, store, vi.fn())).verified).toBe(true);
  });

  it('continues checking other fields when a readback fails', async () => {
    const { session, store, failReadback, faults } = await simulate();
    failReadback.add(GR4_BLE_SLOT_DATA[1]);
    faults.add(GR4_BLE_WHITE_BALANCE);
    await session.unlock(vi.fn());
    expect(await session.apply(1, action, store, vi.fn())).toMatchObject({
      verified: false, fields: { data: 'read failed', name: 'pass', wb: 'mismatch' },
    });
  });

  it('discloses global changes and skips unmapped modes', async () => {
    const message = confirmation(1, action);
    for (const word of ['Caution', 'Custom 1', recipe.name, recipe.look.effect, 'global white balance', 'Daylight']) {
      expect(message).toContain(word);
    }
    const manual = { ...action, recipe: { ...recipe, wb: { ...recipe.wb, mode: 'Fluorescent D' } } };
    expect(confirmation(2, manual)).toContain('unchanged');
    const { session, store, writes } = await simulate();
    await session.unlock(vi.fn());
    expect(await session.apply(2, manual, store, vi.fn())).toEqual({ verified: true, fields: pass, wbWritten: false });
    expect(writes).not.toContain(GR4_BLE_WHITE_BALANCE);
  });

  it('preserves the original backup when retrying after a failed write (B1)', async () => {
    const { session, store, device, values, failWrites } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[3])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[3])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    failWrites.add(GR4_BLE_SLOT_NAMES[3]);
    await session.unlock(vi.fn());
    await expect(session.apply(3, action, store, vi.fn())).rejects.toThrow('Write interrupted');

    // Retry succeeds: original pre-failure backup must still be preserved and restorable
    failWrites.clear();
    await session.unlock(vi.fn());
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);

    const backup = loadBackup(store, device, 3);
    expect(backup).toMatchObject(original);
    if (!backup) throw new Error('Original backup was lost on retry');
    await session.unlock(vi.fn());
    expect((await session.apply(3, { kind: 'restore', backup }, store, vi.fn())).verified).toBe(true);
    expect(values.get(GR4_BLE_SLOT_DATA[3])).toEqual(original.data);
    expect(values.get(GR4_BLE_SLOT_NAMES[3])).toEqual(original.name);
    expect(values.get(GR4_BLE_WHITE_BALANCE)).toEqual(original.wb);
  });

  it('keeps append-only backup history across consecutive writes so the original stays restorable (B1)', async () => {
    const { session, store, device, values } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[3])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[3])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    const secondRecipe = { ...recipe, name: 'Second Try', look: { ...recipe.look, effect: 'Negative Film' } };

    await session.unlock(vi.fn());
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);
    await session.unlock(vi.fn());
    expect((await session.apply(3, { kind: 'write', recipe: secondRecipe }, store, vi.fn())).verified).toBe(true);

    const listing = listBackups(store, device, 3);
    expect(listing.matched).toHaveLength(2);
    const earliest = listing.matched[listing.matched.length - 1];
    expect(earliest).toMatchObject(original);

    await session.unlock(vi.fn());
    expect((await session.apply(3, { kind: 'restore', backup: earliest }, store, vi.fn())).verified).toBe(true);
    expect(values.get(GR4_BLE_SLOT_DATA[3])).toEqual(original.data);
    expect(values.get(GR4_BLE_SLOT_NAMES[3])).toEqual(original.name);
    expect(values.get(GR4_BLE_WHITE_BALANCE)).toEqual(original.wb);
  });

  it('lists saved backups for explicit restore when Chrome assigns a new device.id (B2 + N2)', async () => {
    const { session, store, device, values } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[2])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[2])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    await session.unlock(vi.fn());
    expect((await session.apply(2, action, store, vi.fn())).verified).toBe(true);

    // Same physical camera reconnects after browser restart with a new random Web Bluetooth device.id
    const restartedDevice: Gr4Device = { ...device, id: 'chrome-restart-new-id', name: 'GR_TEST' };
    expect(loadBackup(store, restartedDevice, 2)).toBeNull();
    const listing = listBackups(store, restartedDevice, 2);
    expect(listing.matched).toHaveLength(0);
    expect(listing.otherDevice).toHaveLength(1);
    const saved = listing.otherDevice[0];
    expect(saved).toMatchObject(original);

    const restoreAction = {
      kind: 'restore',
      backup: saved,
      fromOtherDevice: true,
      deviceName: saved.deviceName,
      savedAt: saved.savedAt,
    } as const;
    const dialog = confirmation(2, restoreAction);
    expect(dialog).toContain('Custom 2');
    expect(dialog).toContain('Monotone');
    expect(dialog).toContain('different browser session ID');
    expect(dialog).toContain('global white balance');

    const restartedSession = await Gr4Session.connect(restartedDevice);
    await restartedSession.unlock(vi.fn());
    expect((await restartedSession.apply(2, restoreAction, store, vi.fn())).verified).toBe(true);
    expect(values.get(GR4_BLE_SLOT_DATA[2])).toEqual(original.data);
    expect(values.get(GR4_BLE_SLOT_NAMES[2])).toEqual(original.name);
    expect(values.get(GR4_BLE_WHITE_BALANCE)).toEqual(original.wb);
  });

  it('still reports verified restore with warning when storage quota is full (N4)', async () => {
    const { session, store, device, values } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[1])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[1])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    await session.unlock(vi.fn());
    expect((await session.apply(1, action, store, vi.fn())).verified).toBe(true);
    const backup = loadBackup(store, device, 1);
    if (!backup) throw new Error('Missing backup');

    const quotaStore = {
      getItem: (key: string) => store.getItem(key),
      setItem() { throw new Error('QuotaExceededError'); },
    };
    await session.unlock(vi.fn());
    const report = await session.apply(1, { kind: 'restore', backup }, quotaStore, vi.fn());
    expect(report.verified).toBe(true);
    expect(report.fields).toEqual(pass);
    expect(report.warning).toMatch(/Storage full|browser storage/i);
    expect(values.get(GR4_BLE_SLOT_DATA[1])).toEqual(original.data);
  });

  it('backs up a camera-body preset edited after a failed write without losing either V1 or V2', async () => {
    const { session, store, device, values, failWrites } = await simulate();
    const v1 = {
      data: values.get(GR4_BLE_SLOT_DATA[3])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[3])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    // 1. First write is rejected before landing; V1 is now pending.
    failWrites.add(GR4_BLE_SLOT_DATA[3]);
    await session.unlock(vi.fn());
    await expect(session.apply(3, action, store, vi.fn())).rejects.toThrow('Write interrupted');

    // 2. User saves a brand-new preset V2 directly on the camera body.
    const v2Data = new Uint8Array(56);
    v2Data.set([1, 0, 13, 0]);
    v2Data[55] = 77;
    const v2Name = new Uint8Array(32);
    v2Name.set([86, 50, 0, 9]);
    const v2Wb = Uint8Array.of(3);
    values.set(GR4_BLE_SLOT_DATA[3], v2Data.slice());
    values.set(GR4_BLE_SLOT_NAMES[3], v2Name.slice());
    values.set(GR4_BLE_WHITE_BALANCE, v2Wb.slice());

    // 3. Subsequent write must fail closed if storage refuses to append V2, and otherwise back up V2 while keeping V1.
    failWrites.clear();
    await session.unlock(vi.fn());
    await expect(
      session.apply(3, action, { ...store, setItem() { throw new Error('Quota'); } }, vi.fn()),
    ).rejects.toThrow('Quota');
    expect(values.get(GR4_BLE_SLOT_DATA[3])).toEqual(v2Data);

    await session.unlock(vi.fn());
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);

    const listing = listBackups(store, device, 3);
    expect(listing.matched.some(item => item.data[55] === 77 && item.wb[0] === 3)).toBe(true);
    expect(listing.matched.some(item => item.data[55] === 255 && item.wb[0] === 0xfe)).toBe(true);
    // Default restore choice remains the intact V1 original
    expect(loadBackup(store, device, 3)).toMatchObject(v1);
  });

  it('never drops the newest backup when history exceeds 48 entries across many Chrome device IDs', async () => {
    const { store, values } = await simulate();
    // Fill 16 device IDs x 3 slots = 48 entries
    for (let d = 0; d < 16; d += 1) {
      const sim = await simulate();
      const dev: Gr4Device = { ...sim.device, id: `chrome-id-${d}`, name: 'GR_MANY' };
      const sess = await Gr4Session.connect(dev);
      for (const slot of [1, 2, 3] as const) {
        await sess.unlock(vi.fn());
        expect((await sess.apply(slot, action, store, vi.fn())).verified).toBe(true);
      }
    }
    // 17th session writes two distinct presets on slot 2 -> both non-earliest newest backup & earliest survive pruning
    const sim17 = await simulate();
    const freshData1 = new Uint8Array(56);
    freshData1.set([1, 0, 6, 0]);
    freshData1[55] = 123;
    sim17.values.set(GR4_BLE_SLOT_DATA[2], freshData1.slice());
    const dev17: Gr4Device = { ...sim17.device, id: 'chrome-id-16', name: 'GR_MANY' };
    const sess17 = await Gr4Session.connect(dev17);
    await sess17.unlock(vi.fn());
    expect((await sess17.apply(2, action, store, vi.fn())).verified).toBe(true);

    const freshData2 = new Uint8Array(56);
    freshData2.set([1, 0, 13, 0]);
    freshData2[55] = 200;
    sim17.values.set(GR4_BLE_SLOT_DATA[2], freshData2.slice());
    await sess17.unlock(vi.fn());
    expect((await sess17.apply(2, action, store, vi.fn())).verified).toBe(true);

    const saved = loadBackup(store, dev17, 2);
    expect(saved).not.toBeNull();
    expect(saved?.data[55]).toBe(200);
    expect(values.size).toBeGreaterThan(0);
  });

  it('keeps V1 as the pending default when Write A -> Restore V1 -> Write B fails -> Retry B', async () => {
    const { session, store, device, values, failWrites } = await simulate();
    const v1 = {
      data: values.get(GR4_BLE_SLOT_DATA[3])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[3])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };
    const recipeB = { ...recipe, name: 'Recipe B', look: { ...recipe.look, effect: 'Negative Film' } };

    // 1. Write A succeeds; V1 backed up and pending cleared.
    await session.unlock(vi.fn());
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);

    // 2. Restore V1 succeeds.
    const v1Backup = loadBackup(store, device, 3);
    expect(v1Backup).toMatchObject(v1);
    if (!v1Backup) throw new Error('Missing V1 backup');
    await session.unlock(vi.fn());
    expect((await session.apply(3, { kind: 'restore', backup: v1Backup }, store, vi.fn())).verified).toBe(true);

    // 3. Write B fails halfway after writing data; V1 must be marked pending and stay the default.
    failWrites.add(GR4_BLE_SLOT_NAMES[3]);
    await session.unlock(vi.fn());
    await expect(session.apply(3, { kind: 'write', recipe: recipeB }, store, vi.fn())).rejects.toThrow('Write interrupted');
    expect(loadBackup(store, device, 3)).toMatchObject(v1);

    // 4. Retry B succeeds; both onBackup and loadBackup must still select V1 (not the half-written slot or A).
    failWrites.clear();
    const onRetryBackup = vi.fn();
    await session.unlock(vi.fn());
    expect((await session.apply(3, { kind: 'write', recipe: recipeB }, store, onRetryBackup)).verified).toBe(true);
    expect(onRetryBackup).toHaveBeenCalledWith(expect.objectContaining(v1));
    expect(loadBackup(store, device, 3)).toMatchObject(v1);
  });

  it('skips corrupt backup entries without blocking listing or new writes and preserves raw corrupt JSON', async () => {
    const { session, store, device } = await simulate();
    store.setItem('colorful.gr4.backups.v2', JSON.stringify([{ bad: true }]));
    expect(listBackups(store, device, 1).matched).toEqual([]);
    await session.unlock(vi.fn());
    expect((await session.apply(1, action, store, vi.fn())).verified).toBe(true);
    expect(loadBackup(store, device, 1)).not.toBeNull();
    expect(store.getItem('colorful.gr4.backups.v2.corrupt')).toBe(JSON.stringify([{ bad: true }]));
  });

  it.each(['write', 'restore'] as const)(
    'self-invalidates on gattserverdisconnected so stale %s never mutates backups or writes to a reconnected Read-Only camera',
    async (kind) => {
      const values = new Map<string, Uint8Array>([[GR4_BLE_WHITE_BALANCE, Uint8Array.of(0x01)]]);
      for (const s of [1, 2, 3] as const) {
        const data = new Uint8Array(56);
        data.set([1, 0, s, 0]);
        data[55] = 255;
        const name = new Uint8Array(32);
        name.set([65, 0, 128, s]);
        values.set(GR4_BLE_SLOT_DATA[s], data);
        values.set(GR4_BLE_SLOT_NAMES[s], name);
      }

      let connected = false;
      const listeners = new Set<() => void>();
      const shootingWrites: string[] = [];
      let releaseWbRead: (() => void) | null = null;
      let notifyWbReadStarted: (() => void) | null = null;
      const wbReadStarted = new Promise<void>(resolve => { notifyWbReadStarted = resolve; });
      let gateNextWb = false;

      const device: Gr4Device = {
        id: 'sim-b4',
        name: 'GR_IV',
        addEventListener(type, fn) {
          if (type === 'gattserverdisconnected') listeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === 'gattserverdisconnected') listeners.delete(fn);
        },
        gatt: {
          get connected() { return connected; },
          async connect() { connected = true; },
          disconnect() {
            connected = false;
            for (const fn of Array.from(listeners)) fn();
          },
          async getPrimaryService(service) {
            if (service === control) {
              return {
                async getCharacteristic(uuid) {
                  if (uuid !== GR4_BLE_DEVICE_NAME) throw Error('Wrong control char');
                  return {
                    async readValue() { return new DataView(new ArrayBuffer(0)); },
                    async writeValueWithResponse() {},
                  };
                },
              };
            }
            if (service !== GR4_BLE_SHOOTING_SERVICE) throw Error('Absent');
            return {
              async getCharacteristic(uuid) {
                if (!values.has(uuid)) throw Error('Wrong char');
                return {
                  async readValue() {
                    if (uuid === GR4_BLE_WHITE_BALANCE && gateNextWb) {
                      gateNextWb = false;
                      await new Promise<void>(resolve => {
                        releaseWbRead = resolve;
                        notifyWbReadStarted?.();
                      });
                    }
                    const bytes = values.get(uuid)!.slice();
                    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                  },
                  async writeValueWithResponse(bytes) {
                    shootingWrites.push(uuid);
                    values.set(uuid, bytes.slice());
                  },
                };
              },
            };
          },
        },
      };

      const saved = new Map<string, string>();
      const store = {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => { saved.set(key, value); },
      };

      // Seed a prior backup when testing the restore path
      const seedSession = await Gr4Session.connect(device);
      if (kind === 'restore') {
        await seedSession.unlock(vi.fn());
        await seedSession.apply(3, action, store, vi.fn());
        shootingWrites.length = 0;
      }
      seedSession.invalidate();

      const session1 = await Gr4Session.connect(device);
      expect(listeners.size).toBe(1);
      await session1.unlock(vi.fn());

      const slotAction =
        kind === 'write'
          ? action
          : ({ kind: 'restore', backup: loadBackup(store, device, 3)! } as const);

      const snapshotBefore = saved.get('colorful.gr4.backups.v2');
      const onBackup = vi.fn();
      gateNextWb = true;
      const pendingApply = session1.apply(3, slotAction, store, onBackup);
      // Wait deterministically for pre-write WB read to park on releaseWbRead
      await wbReadStarted;
      expect(releaseWbRead).not.toBeNull();

      // Emit unexpected disconnect -> session1 self-invalidates and detaches its listener
      device.gatt!.disconnect();
      expect(session1.isInvalidated()).toBe(true);
      expect(listeners.size).toBe(0);

      // Reconnect SAME device into a fresh Read-Only-Locked session2
      const session2 = await Gr4Session.connect(device);
      expect(device.gatt!.connected).toBe(true);
      expect(listeners.size).toBe(1);

      // Now resolve stale pre-write WB read from session1
      releaseWbRead!();
      await expect(pendingApply).rejects.toThrow('Reconnect the camera first.');

      // Hardware safety assertions: zero characteristic writes, zero backup mutations, session2 intact!
      expect(shootingWrites).toEqual([]);
      expect(onBackup).not.toHaveBeenCalled();
      expect(saved.get('colorful.gr4.backups.v2')).toBe(snapshotBefore);
      expect(session2.isInvalidated()).toBe(false);
      expect(listeners.size).toBe(1);
      session2.invalidate();
      expect(listeners.size).toBe(0);
    },
  );

  it('B5: stale unlock characteristic lookup after same-device reconnect performs zero control writes', async () => {
    const controlWrites: Uint8Array[] = [];
    const listeners = new Set<() => void>();
    let connected = false;
    let releaseCharLookup: (() => void) | null = null;
    let markLookupStarted: (() => void) | null = null;
    const lookupStarted = new Promise<void>(resolve => { markLookupStarted = resolve; });

    const controlChar = {
      async readValue() {
        return new DataView(new Uint8Array(0).buffer);
      },
      async writeValueWithResponse(bytes: Uint8Array) {
        controlWrites.push(bytes.slice());
      },
    };
    const controlService = {
      async getCharacteristic(uuid: string) {
        if (uuid === GR4_BLE_DEVICE_NAME) {
          markLookupStarted?.();
          await new Promise<void>(resolve => { releaseCharLookup = resolve; });
        }
        return controlChar;
      },
    };
    const shootingService = {
      async getCharacteristic() {
        return controlChar;
      },
    };
    const device: Gr4Device = {
      id: 'gr4-b5-unlock',
      name: 'GR_IV',
      gatt: {
        get connected() {
          return connected;
        },
        async connect() {
          connected = true;
          return this;
        },
        disconnect() {
          if (!connected) return;
          connected = false;
          const snapshot = Array.from(listeners);
          for (const listener of snapshot) listener();
        },
        async getPrimaryService(uuid: string) {
          return uuid === GR4_BLE_CONTROL_SERVICE ? controlService : shootingService;
        },
      },
      addEventListener(_type, listener) {
        listeners.add(listener);
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener);
      },
    };

    const session1 = await Gr4Session.connect(device);
    const warn = vi.fn();
    const pendingUnlock = session1.unlock(warn);
    await lookupStarted;
    expect(releaseCharLookup).not.toBeNull();

    // Unexpected disconnect invalidates session1
    device.gatt!.disconnect();
    expect(session1.isInvalidated()).toBe(true);
    expect(listeners.size).toBe(0);

    // Reconnect SAME device into a fresh Read-Only-Locked session2
    const session2 = await Gr4Session.connect(device);
    expect(device.gatt!.connected).toBe(true);
    expect(listeners.size).toBe(1);

    // Resolve old characteristic lookup -> must reject with zero control writes
    releaseCharLookup!();
    await expect(pendingUnlock).rejects.toThrow('Reconnect the camera first.');
    expect(controlWrites).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(session2.isInvalidated()).toBe(false);
    session2.invalidate();
    expect(listeners.size).toBe(0);
  });

  it('captures all 3 Custom slots and global WB read-only (zero writes, locked, deduplicated, atomic fail-closed)', async () => {
    const { session, store, device, writes, values } = await simulate();
    // Read-Only Lock stays ON (never calling unlock())
    const captured = await session.captureAllSlotBackups(store);
    expect(writes).toEqual([]);
    expect(captured.addedCount).toBe(3);
    expect(captured.records).toHaveLength(3);
    expect(captured.slots).toHaveLength(3);
    expect(captured.bundle.schemaVersion).toBe(1);
    expect(captured.bundle.camera).toBe('ricoh-gr4');
    expect(captured.bundle.slots).toHaveLength(3);
    expect(captured.bundle.slots[0].dataHex).toHaveLength(112);
    expect(captured.bundle.slots[0].nameHex).toHaveLength(64);
    expect(captured.bundle.slots[0].wbHex).toBe('fe');

    for (const slot of [1, 2, 3] as const) {
      const saved = loadBackup(store, device, slot);
      expect(saved).not.toBeNull();
      expect(saved?.data).toEqual(values.get(GR4_BLE_SLOT_DATA[slot]));
      expect(saved?.name).toEqual(values.get(GR4_BLE_SLOT_NAMES[slot]));
      expect(saved?.wb).toEqual(values.get(GR4_BLE_WHITE_BALANCE));
    }

    // Immediate repeat with unchanged camera deduplicates cleanly
    const repeat = await session.captureAllSlotBackups(store);
    expect(repeat.addedCount).toBe(0);
    expect(listBackups(store, device, 1).matched).toHaveLength(1);
    expect(writes).toEqual([]);

    // Atomic fail-closed on truncated slot 3 name -> no partial writes to storage
    const freshSim = await simulate();
    freshSim.values.set(GR4_BLE_SLOT_NAMES[3], new Uint8Array(31));
    await expect(freshSim.session.captureAllSlotBackups(freshSim.store)).rejects.toThrow(/Incomplete/);
    expect(freshSim.store.getItem('colorful.gr4.backups.v2')).toBeNull();
    expect(freshSim.writes).toEqual([]);
  });

  it('aborts captureAllSlotBackups with zero storage mutations when disconnected mid-read', async () => {
    const values = new Map<string, Uint8Array>([[GR4_BLE_WHITE_BALANCE, Uint8Array.of(0x01)]]);
    for (const s of [1, 2, 3] as const) {
      const data = new Uint8Array(56);
      data.set([1, 0, s, 0]);
      const name = new Uint8Array(32);
      name.set([65, 0, 0, s]);
      values.set(GR4_BLE_SLOT_DATA[s], data);
      values.set(GR4_BLE_SLOT_NAMES[s], name);
    }
    let connected = false;
    const listeners = new Set<() => void>();
    let releaseWb: (() => void) | null = null;
    let markWbStarted: (() => void) | null = null;
    const wbStarted = new Promise<void>(resolve => { markWbStarted = resolve; });

    const device: Gr4Device = {
      id: 'sim-snap-disconnect',
      name: 'GR_IV',
      addEventListener(type, fn) { if (type === 'gattserverdisconnected') listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'gattserverdisconnected') listeners.delete(fn); },
      gatt: {
        get connected() { return connected; },
        async connect() { connected = true; },
        disconnect() {
          connected = false;
          for (const fn of Array.from(listeners)) fn();
        },
        async getPrimaryService(service) {
          if (service !== GR4_BLE_SHOOTING_SERVICE) throw Error('Absent');
          return {
            async getCharacteristic(uuid) {
              return {
                async readValue() {
                  if (uuid === GR4_BLE_WHITE_BALANCE) {
                    markWbStarted?.();
                    await new Promise<void>(resolve => { releaseWb = resolve; });
                  }
                  const bytes = values.get(uuid)!.slice();
                  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                },
              };
            },
          };
        },
      },
    };
    const saved = new Map<string, string>();
    const store = {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => { saved.set(k, v); },
    };

    const session = await Gr4Session.connect(device);
    const pending = session.captureAllSlotBackups(store);
    await wbStarted;
    device.gatt!.disconnect();
    releaseWb!();
    await expect(pending).rejects.toThrow('Reconnect the camera first.');
    expect(saved.size).toBe(0);
  });

  it('marks captured slot as duringRetry while a pending pre-failure backup exists so loadBackup still selects the original after retry', async () => {
    const { session, store, device, values, failWrites } = await simulate();
    const original = {
      data: values.get(GR4_BLE_SLOT_DATA[3])!.slice(),
      name: values.get(GR4_BLE_SLOT_NAMES[3])!.slice(),
      wb: values.get(GR4_BLE_WHITE_BALANCE)!.slice(),
    };

    // 1. Write to Custom 3 fails halfway after writing data -> original V1 is pending
    failWrites.add(GR4_BLE_SLOT_NAMES[3]);
    await session.unlock(vi.fn());
    await expect(session.apply(3, action, store, vi.fn())).rejects.toThrow('Write interrupted');

    // 2. Capture all 3 slots while Custom 3 is in partial/unverified state
    const captured = await session.captureAllSlotBackups(store);
    const slot3Capture = captured.records.find(r => r.slot === 3);
    expect(slot3Capture?.duringRetry).toBe(true);

    // 3. Retry write succeeds -> clears pending on V1; loadBackup MUST still select original V1 (not partial capture)
    failWrites.clear();
    await session.unlock(vi.fn());
    expect((await session.apply(3, action, store, vi.fn())).verified).toBe(true);
    expect(loadBackup(store, device, 3)).toMatchObject(original);
  });

  it('preserves a deduplicated slot record across 48-entry pruning during captureAllSlotBackups', async () => {
    const { session, store, device, values } = await simulate();
    // Seed an earlier distinct Custom 1 backup first so our target Custom 1 record is NOT the earliest-for-slot-1
    const earliestData = new Uint8Array(56);
    earliestData.set([1, 0, 1, 0]);
    earliestData[55] = 11;
    values.set(GR4_BLE_SLOT_DATA[1], earliestData.slice());
    await session.captureAllSlotBackups(store);

    // Now set Custom 1 to target state (marker byte 77) and capture -> this record sits at index ~3
    const targetData = new Uint8Array(56);
    targetData.set([1, 0, 6, 0]);
    targetData[55] = 77;
    values.set(GR4_BLE_SLOT_DATA[1], targetData.slice());
    await session.captureAllSlotBackups(store);

    // Fill history to exactly 48 records (4 from original device + 44 from other devices = 48)
    // so target Custom 1 (marker byte 77) is still present before capture, outside the newest 16,
    // and NOT the earliest record for slot 1.
    for (let d = 0; d < 14; d += 1) {
      const simOther = await simulate();
      const devOther: Gr4Device = { ...simOther.device, id: `other-dev-${d}`, name: 'GR_OTHER' };
      const sessOther = await Gr4Session.connect(devOther);
      await sessOther.captureAllSlotBackups(store);
    }
    const simExtra = await simulate();
    const devExtra: Gr4Device = { ...simExtra.device, id: 'other-dev-extra', name: 'GR_OTHER' };
    const sessExtra = await Gr4Session.connect(devExtra);
    await sessExtra.unlock(vi.fn());
    await sessExtra.apply(2, action, store, vi.fn());
    await sessExtra.unlock(vi.fn());
    await sessExtra.apply(3, action, store, vi.fn());

    // Confirm history is at the 48-entry cap and target Custom 1 (marker byte 77) is currently stored
    expect(JSON.parse(store.getItem('colorful.gr4.backups.v2') ?? '[]')).toHaveLength(48);
    expect(loadBackup(store, device, 1)?.data[55]).toBe(77);

    // Mutate slots 2 & 3 on our original device while keeping Custom 1 unchanged (so Custom 1 deduplicates!)
    const newSlot2 = new Uint8Array(56);
    newSlot2.set([1, 0, 13, 0]);
    newSlot2[55] = 88;
    const newSlot3 = new Uint8Array(56);
    newSlot3.set([1, 0, 14, 0]);
    newSlot3[55] = 99;
    values.set(GR4_BLE_SLOT_DATA[2], newSlot2.slice());
    values.set(GR4_BLE_SLOT_DATA[3], newSlot3.slice());

    const captured = await session.captureAllSlotBackups(store);
    expect(captured.addedCount).toBe(2); // slots 2 & 3 new; slot 1 deduplicated
    expect(JSON.parse(store.getItem('colorful.gr4.backups.v2') ?? '[]')).toHaveLength(48);
    // Deduplicated Custom 1 record (marker byte 77) MUST survive pruning and be returned by loadBackup!
    const loaded1 = loadBackup(store, device, 1);
    expect(loaded1).not.toBeNull();
    expect(loaded1?.data[55]).toBe(77);
  });
});
