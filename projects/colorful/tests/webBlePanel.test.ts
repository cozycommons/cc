import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GR4_BLE_SHOOTING_SERVICE,
  GR4_BLE_SLOT_DATA,
  GR4_BLE_SLOT_NAMES,
  GR4_BLE_WHITE_BALANCE,
} from '../src/core/ble.ts';
import type { Gr4Device } from '../src/core/bleSession.ts';
import { STARTER_RECIPES } from '../src/core/recipeV1.ts';
import { WebBlePanel } from '../frontend/src/components/WebBlePanel.tsx';
import { createDomHarness, type MountedHarness } from './domHarness.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSimulatedBleDevice(wbByte = 0x01) {
  const values = new Map<string, Uint8Array>([[GR4_BLE_WHITE_BALANCE, Uint8Array.of(wbByte)]]);
  for (const slot of [1, 2, 3] as const) {
    const data = new Uint8Array(56);
    data.set([1, 0, slot, 0]);
    data[55] = 255;
    const name = new Uint8Array(32);
    name.set([83, 108, 111, 116, 32, 48 + slot]); // "Slot 1/2/3"
    values.set(GR4_BLE_SLOT_DATA[slot], data);
    values.set(GR4_BLE_SLOT_NAMES[slot], name);
  }

  let connected = false;
  let nextConnectGate: Deferred<void> | null = null;
  let nextWbReadGate: Deferred<Uint8Array> | null = null;
  const listeners = new Set<() => void>();

  const fireDisconnected = () => {
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const device: Gr4Device = {
    id: 'sim-gr4-01',
    name: 'GR_IV_TEST',
    addEventListener(type, listener) {
      if (type === 'gattserverdisconnected') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'gattserverdisconnected') listeners.delete(listener);
    },
    gatt: {
      get connected() {
        return connected;
      },
      async connect() {
        if (nextConnectGate) {
          const gate = nextConnectGate;
          nextConnectGate = null;
          await gate.promise;
        }
        connected = true;
      },
      disconnect() {
        const wasConnected = connected;
        connected = false;
        if (wasConnected) {
          fireDisconnected();
        }
      },
      async getPrimaryService(service) {
        if (service !== GR4_BLE_SHOOTING_SERVICE) throw new Error('Absent service');
        return {
          async getCharacteristic(uuid) {
            if (!values.has(uuid)) throw new Error(`Unknown characteristic ${uuid}`);
            return {
              async readValue() {
                if (uuid === GR4_BLE_WHITE_BALANCE && nextWbReadGate) {
                  const gate = nextWbReadGate;
                  nextWbReadGate = null;
                  const bytes = await gate.promise;
                  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

  return {
    device,
    listenerCount: () => listeners.size,
    gateNextConnect() {
      nextConnectGate = deferred<void>();
      return nextConnectGate;
    },
    gateNextWbRead() {
      nextWbReadGate = deferred<Uint8Array>();
      return nextWbReadGate;
    },
    emitUnexpectedDisconnect() {
      connected = false;
      fireDisconnected();
    },
  };
}

let harness: MountedHarness | null = null;

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (harness) {
    await harness.unmount();
    harness = null;
  }
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  await React.act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

function readCameraWbReadbackCell(mounted: MountedHarness): string {
  for (const row of mounted.findByTag('tr')) {
    const cells = row.queryAll((el) => el.tagName === 'TD');
    if (cells.length >= 2 && cells[0].textContent.trim() === 'Camera WB Readback') {
      return cells[1].textContent.trim();
    }
  }
  throw new Error('Camera WB Readback row not found');
}

describe('P2 regression: WebBlePanel reconnect failure, unexpected GATT disconnect, and stale snapshots', () => {
  it('clears stale WB during reconnect delay and resets to disconnected controls when reconnect rejects', async () => {
    vi.useFakeTimers();
    const sim = makeSimulatedBleDevice(0x01); // Daylight (0x01)
    const bluetooth = {
      requestDevice: vi.fn().mockResolvedValue(sim.device),
    };
    const notices: string[] = [];

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => notices.push(msg),
      }),
    );

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');

    // 1. Initial connect populates Daylight and connected-session controls
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
    expect(harness.findButtons('Read-Only Diagnostic')[0]?.disabled).toBe(false);
    expect(harness.findButtons('2x Reconnect Check')[0]?.disabled).toBe(false);
    expect(sim.listenerCount()).toBe(1);

    // 2. Start 2x Reconnect Check with a gated connect promise that will reject
    const reconnectGate = sim.gateNextConnect();
    await harness.clickButton('2x Reconnect Check');

    // During the 450ms reconnect delay, stale Daylight MUST NOT be displayed!
    expect(readCameraWbReadbackCell(harness)).toBe('Refreshing…');
    expect(readCameraWbReadbackCell(harness)).not.toBe('Daylight');

    // Advance past the 450ms delay so Gr4Session.connect() awaits reconnectGate
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(readCameraWbReadbackCell(harness)).toBe('Refreshing…');
    expect(readCameraWbReadbackCell(harness)).not.toBe('Daylight');

    // 3. Reject reconnect -> WB transitions to Not connected, connected controls cleared, error surfaced
    await React.act(async () => {
      reconnectGate.reject(new Error('GATT reconnect rejected by camera'));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('GATT reconnect rejected by camera');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(harness.container.textContent).not.toContain('Disconnect (GR_IV_TEST)');
    expect(harness.findButtons('Read-Only Diagnostic')[0]?.disabled).toBe(true);
    expect(harness.findButtons('2x Reconnect Check')[0]?.disabled).toBe(true);
    expect(sim.listenerCount()).toBe(0);
  });

  it('clears WB and connected controls on unexpected gattserverdisconnected and discards stale in-flight snapshot', async () => {
    const sim = makeSimulatedBleDevice(0x01); // Daylight
    const bluetooth = {
      requestDevice: vi.fn().mockResolvedValue(sim.device),
    };

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );

    // Connect & verify initial Daylight
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
    expect(sim.listenerCount()).toBe(1);

    // Start an async Read-Only Diagnostic whose WB read stays pending
    const staleWbRead = sim.gateNextWbRead();
    await harness.clickButton('Read-Only Diagnostic');
    await flushMicrotasks();
    expect(readCameraWbReadbackCell(harness)).toBe('Refreshing…');

    // Fire unexpected gattserverdisconnected WHILE the snapshot read is still in flight
    await React.act(async () => {
      sim.emitUnexpectedDisconnect();
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Immediately disconnected: WB shows Not connected, controls cleared, disconnect error surfaced
    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Camera disconnected unexpectedly');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(harness.container.textContent).not.toContain('Disconnect (GR_IV_TEST)');
    expect(harness.findButtons('Read-Only Diagnostic')[0]?.disabled).toBe(true);
    expect(harness.findButtons('2x Reconnect Check')[0]?.disabled).toBe(true);
    expect(sim.listenerCount()).toBe(0);

    // Now resolve the stale deferred snapshot from before the disconnect -> MUST NOT repopulate WB or session!
    await React.act(async () => {
      staleWbRead.resolve(Uint8Array.of(0x01)); // Daylight
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(harness.container.textContent).not.toContain('Disconnect (GR_IV_TEST)');
    expect(harness.container.textContent).not.toContain('Camera Custom 1-3 Snapshot');
  });

  it('clears idle connected state immediately on unexpected gattserverdisconnected and cleans up listener on unmount', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = {
      requestDevice: vi.fn().mockResolvedValue(sim.device),
    };

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );

    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(sim.listenerCount()).toBe(1);

    // Unexpected disconnect while idle
    await React.act(async () => {
      sim.emitUnexpectedDisconnect();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Camera disconnected unexpectedly');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(sim.listenerCount()).toBe(0);
  });

  it('completes a healthy 2x reconnect check without clobbering state on intentional gattserverdisconnected and cleans up listener on unmount', async () => {
    vi.useFakeTimers();
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = {
      requestDevice: vi.fn().mockResolvedValue(sim.device),
    };
    const notices: string[] = [];

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => notices.push(msg),
      }),
    );

    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(sim.listenerCount()).toBe(1);

    // Start healthy 2x reconnect check (device.gatt.disconnect() fires gattserverdisconnected intentionally)
    await harness.clickButton('2x Reconnect Check');
    expect(readCameraWbReadbackCell(harness)).toBe('Refreshing…');

    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    await flushMicrotasks();
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
    expect(notices).toContain('2x read-only reconnect check passed.');
    expect(sim.listenerCount()).toBe(1);

    await harness.unmount();
    harness = null;
    expect(sim.listenerCount()).toBe(0);
  });
});
