import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GR4_BLE_CONTROL_SERVICE,
  GR4_BLE_DEVICE_NAME,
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
  let nextServiceGate: Deferred<void> | null = null;
  let nextWbReadGate: Deferred<Uint8Array> | null = null;
  let failNextWrite = false;
  const shootingWrites: string[] = [];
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
        if (service === GR4_BLE_CONTROL_SERVICE) {
          return {
            async getCharacteristic(uuid) {
              if (uuid !== GR4_BLE_DEVICE_NAME) throw new Error(`Unknown control char ${uuid}`);
              return {
                async readValue() {
                  return new DataView(new ArrayBuffer(0));
                },
                async writeValueWithResponse() {},
              };
            },
          };
        }
        if (service !== GR4_BLE_SHOOTING_SERVICE) throw new Error('Absent service');
        if (nextServiceGate) {
          const gate = nextServiceGate;
          nextServiceGate = null;
          await gate.promise;
        }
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
              async writeValueWithResponse(bytes) {
                if (failNextWrite || !connected) {
                  failNextWrite = false;
                  throw new Error('Late GATT write failed after disconnect');
                }
                shootingWrites.push(uuid);
                values.set(uuid, bytes.slice());
              },
            };
          },
        };
      },
    },
  };

  return {
    device,
    isConnected: () => connected,
    listenerCount: () => listeners.size,
    shootingWriteCount: () => shootingWrites.length,
    resetShootingWrites() {
      shootingWrites.length = 0;
    },
    gateNextConnect() {
      nextConnectGate = deferred<void>();
      return nextConnectGate;
    },
    gateNextServiceDiscovery() {
      nextServiceGate = deferred<void>();
      return nextServiceGate;
    },
    gateNextWbRead() {
      nextWbReadGate = deferred<Uint8Array>();
      return nextWbReadGate;
    },
    setFailNextWrite() {
      failNextWrite = true;
    },
    emitUnexpectedDisconnect(keepConnectedFlag = false) {
      if (!keepConnectedFlag) {
        connected = false;
      }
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

  it('B2.1: handles gattserverdisconnected during initial WB snapshot read before useEffect attaches', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };
    const notices: string[] = [];

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => notices.push(msg),
      }),
    );

    const initialWbGate = sim.gateNextWbRead();
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();

    // Listener MUST already be attached imperatively before initial WB snapshot completes
    expect(sim.listenerCount()).toBe(1);

    // Emit unexpected disconnect while initial WB read is still pending
    await React.act(async () => {
      sim.emitUnexpectedDisconnect();
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Now resolve the stale initial WB read
    await React.act(async () => {
      initialWbGate.resolve(Uint8Array.of(0x01));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(sim.isConnected()).toBe(false);
    expect(sim.listenerCount()).toBe(0);
    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(harness.container.textContent).not.toContain('Disconnect (GR_IV_TEST)');
    expect(harness.findButtons('Read-Only Diagnostic')[0]?.disabled).toBe(true);
    expect(notices).toHaveLength(0);
  });

  it('B2.2: handles genuine gattserverdisconnected during deferred reconnect service discovery without getting stuck Refreshing', async () => {
    vi.useFakeTimers();
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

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

    // Start 2x Reconnect Check and defer shooting-service discovery after GATT reconnects
    const serviceGate = sim.gateNextServiceDiscovery();
    await harness.clickButton('2x Reconnect Check');
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    await flushMicrotasks();

    // GATT has reconnected and listener is attached during service discovery
    expect(sim.isConnected()).toBe(true);
    expect(sim.listenerCount()).toBe(1);
    expect(readCameraWbReadbackCell(harness)).toBe('Refreshing…');

    // Genuine disconnect during shooting-service discovery MUST NOT be suppressed
    await React.act(async () => {
      sim.emitUnexpectedDisconnect();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Camera disconnected unexpectedly');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(sim.listenerCount()).toBe(0);

    // Late resolution of deferred service discovery must not revive session
    await React.act(async () => {
      serviceGate.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Connect GR IV');
    expect(harness.container.textContent).not.toContain('Disconnect (GR_IV_TEST)');
  });

  it('B3.1: disconnects camera and suppresses onNotify if panel unmounts while initial connect is pending', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };
    const notices: string[] = [];

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => notices.push(msg),
      }),
    );

    const connectGate = sim.gateNextConnect();
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();

    // Unmount before initial connect resolves
    await harness.unmount();
    harness = null;

    // Now resolve the initial connect promise
    await React.act(async () => {
      connectGate.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(sim.isConnected()).toBe(false);
    expect(sim.listenerCount()).toBe(0);
    expect(notices).toHaveLength(0);
  });

  it('B3.2: stale diagnostic read from unmounted panel never disconnects a remounted session on the same device', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

    // Mount #1: connect and start a gated Read-Only Diagnostic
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

    const staleDiagGate = sim.gateNextWbRead();
    await harness.clickButton('Read-Only Diagnostic');
    await flushMicrotasks();

    // Unmount Mount #1 while its diagnostic read is still pending
    await harness.unmount();
    harness = null;
    expect(sim.isConnected()).toBe(false);
    expect(sim.listenerCount()).toBe(0);

    // Mount #2: remount and reconnect to the SAME device
    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(sim.isConnected()).toBe(true);
    expect(sim.listenerCount()).toBe(1);
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');

    // Resolve Mount #1's stale diagnostic read -> MUST NOT disconnect Mount #2!
    await React.act(async () => {
      staleDiagGate.resolve(Uint8Array.of(0x01));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(sim.isConnected()).toBe(true);
    expect(sim.listenerCount()).toBe(1);
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
  });

  it('B3.3: disconnects GATT and cleans listeners when initial shooting-service discovery rejects after GATT connects', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );

    const serviceGate = sim.gateNextServiceDiscovery();
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(sim.isConnected()).toBe(true);

    // Reject shooting-service discovery
    await React.act(async () => {
      serviceGate.reject(new Error('Shooting service unavailable'));
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(sim.isConnected()).toBe(false);
    expect(sim.listenerCount()).toBe(0);
    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Shooting service unavailable');
    expect(harness.container.textContent).toContain('Connect GR IV');
  });

  it('B4: guards late backup callback and late write error after unexpected disconnect during pre-write WB read', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

    harness = createDomHarness({ bluetooth, confirmResult: true });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: () => {},
      }),
    );

    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');

    // Unlock Read-Only Lock
    await harness.clickButton(/Read-Only Lock On/);
    await flushMicrotasks();
    expect(harness.container.textContent).toContain('Read-Only Lock Off');

    // Start Write Custom 3 with gated pre-write WB read and a failing write afterwards
    const preWriteWbGate = sim.gateNextWbRead();
    sim.setFailNextWrite();
    await harness.clickButton('Write Custom 3');
    await flushMicrotasks();

    // Emit unexpected disconnect while pre-write WB read is pending
    // (keepConnectedFlag=true simulates the worst-case race where onBackup fires before GATT write fails!)
    await React.act(async () => {
      sim.emitUnexpectedDisconnect(true);
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).toContain('Camera disconnected unexpectedly');
    expect(harness.container.textContent).not.toContain('Restore Selected Custom 3');

    // Resolve pre-write WB read -> triggers onBackup + failing write inside Gr4Session.apply
    await React.act(async () => {
      preWriteWbGate.resolve(Uint8Array.of(0x01));
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Neither Restore Selected button nor late write error may overwrite disconnected state!
    expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
    expect(harness.container.textContent).not.toContain('Restore Selected Custom 3');
    expect(harness.container.textContent).toContain('Camera disconnected unexpectedly');
    expect(harness.container.textContent).not.toContain('Late GATT write failed after disconnect');
    expect(harness.container.textContent).toContain('Connect GR IV');
  });

  it.each(['write', 'restore'] as const)(
    'Round 4 B4 (%s): stale pre-write WB read resolving after same-device reconnect never writes to Read-Only-Locked camera or mutates backups',
    async (mode) => {
      const sim = makeSimulatedBleDevice(0x01);
      const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

      harness = createDomHarness({ bluetooth, confirmResult: true });
      await harness.render(
        React.createElement(WebBlePanel, {
          recipe: STARTER_RECIPES[0],
          onNotify: () => {},
        }),
      );

      await harness.clickButton('Connect GR IV');
      await flushMicrotasks();

      // For restore mode, first complete one real write so a saved backup exists for Custom 3
      if (mode === 'restore') {
        await harness.clickButton(/Read-Only Lock On/);
        await flushMicrotasks();
        await harness.clickButton('Write Custom 3');
        await flushMicrotasks(12);
        sim.resetShootingWrites();
        expect(harness.container.textContent).toContain('Restore Selected Custom 3');
      }

      // Unlock Read-Only Lock and start gated Write or Restore on Custom 3
      await harness.clickButton(/Read-Only Lock On/);
      await flushMicrotasks();
      expect(harness.container.textContent).toContain('Read-Only Lock Off');

      const backupSnapshotBefore = harness.localStorage.getItem('colorful.gr4.backups.v2');
      const stalePreWriteWb = sim.gateNextWbRead();
      await harness.clickButton(mode === 'write' ? 'Write Custom 3' : 'Restore Selected Custom 3');
      await flushMicrotasks();

      // Unexpected disconnect invalidates session1 immediately
      await React.act(async () => {
        sim.emitUnexpectedDisconnect();
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
      expect(sim.listenerCount()).toBe(0);

      // Reconnect SAME device with Read-Only Lock ON
      await harness.clickButton('Connect GR IV');
      await flushMicrotasks();
      expect(sim.isConnected()).toBe(true);
      expect(sim.listenerCount()).toBe(1);
      expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
      expect(harness.container.textContent).toContain('Read-Only Lock On');

      // Now resolve the stale pre-write WB read from session1
      await React.act(async () => {
        stalePreWriteWb.resolve(Uint8Array.of(0x01));
        await Promise.resolve();
      });
      await flushMicrotasks(10);

      // Zero hardware writes, zero backup mutations, Read-Only session2 intact!
      expect(sim.shootingWriteCount()).toBe(0);
      expect(harness.localStorage.getItem('colorful.gr4.backups.v2')).toBe(backupSnapshotBefore);
      expect(sim.isConnected()).toBe(true);
      expect(sim.listenerCount()).toBe(1);
      expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
      expect(harness.container.textContent).toContain('Read-Only Lock On');
      expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'Round 4 B2: stale shooting-service discovery (%s) never disconnects or breaks replacement session on same device',
    async (outcome) => {
      const sim = makeSimulatedBleDevice(0x01);
      const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };

      harness = createDomHarness({ bluetooth });
      await harness.render(
        React.createElement(WebBlePanel, {
          recipe: STARTER_RECIPES[0],
          onNotify: () => {},
        }),
      );

      // Attempt 1 parks inside shooting-service discovery
      const staleDiscovery = sim.gateNextServiceDiscovery();
      await harness.clickButton('Connect GR IV');
      await flushMicrotasks();
      expect(sim.isConnected()).toBe(true);
      expect(sim.listenerCount()).toBe(1);

      // Disconnect during discovery
      await React.act(async () => {
        sim.emitUnexpectedDisconnect();
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(readCameraWbReadbackCell(harness)).toBe('Not connected');
      expect(sim.listenerCount()).toBe(0);

      // Replacement session connects cleanly to SAME device
      await harness.clickButton('Connect GR IV');
      await flushMicrotasks();
      expect(sim.isConnected()).toBe(true);
      expect(sim.listenerCount()).toBe(1);
      expect(readCameraWbReadbackCell(harness)).toBe('Daylight');

      // Settle Attempt 1's stale discovery promise
      await React.act(async () => {
        if (outcome === 'resolve') {
          staleDiscovery.resolve();
        } else {
          staleDiscovery.reject(new Error('Stale discovery failure'));
        }
        await Promise.resolve();
      });
      await flushMicrotasks();

      // Replacement session MUST stay healthy with exactly 1 listener and Daylight visible
      expect(sim.isConnected()).toBe(true);
      expect(sim.listenerCount()).toBe(1);
      expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
      expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
      expect(harness.container.textContent).not.toContain('Stale discovery failure');
    },
  );

  it('Round 4 B3: late initial gatt.connect() from unmounted Mount 1 never disconnects Mount 2 on same device', async () => {
    const sim = makeSimulatedBleDevice(0x01);
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };
    const mount1Notices: string[] = [];
    const mount2Notices: string[] = [];

    // Mount 1 starts initial gatt.connect() (gated), then unmounts before it resolves
    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => mount1Notices.push(msg),
      }),
    );

    const mount1ConnectGate = sim.gateNextConnect();
    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();

    await harness.unmount();
    harness = null;

    // Mount 2 mounts and connects cleanly to the SAME device
    harness = createDomHarness({ bluetooth });
    await harness.render(
      React.createElement(WebBlePanel, {
        recipe: STARTER_RECIPES[0],
        onNotify: (msg) => mount2Notices.push(msg),
      }),
    );

    await harness.clickButton('Connect GR IV');
    await flushMicrotasks();
    expect(sim.isConnected()).toBe(true);
    expect(sim.listenerCount()).toBe(1);
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(mount2Notices).toHaveLength(1);

    // Now resolve Mount 1's original gatt.connect()
    await React.act(async () => {
      mount1ConnectGate.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Mount 2 MUST stay connected with 1 listener and Daylight; Mount 1 emits zero notifications
    expect(sim.isConnected()).toBe(true);
    expect(sim.listenerCount()).toBe(1);
    expect(readCameraWbReadbackCell(harness)).toBe('Daylight');
    expect(harness.container.textContent).toContain('Disconnect (GR_IV_TEST)');
    expect(mount1Notices).toHaveLength(0);
  });

  it('snapshots all 3 camera slots read-only while locked and shows post-write U1/U2/U3 Save Settings guard', async () => {
    const sim = makeSimulatedBleDevice(0x01); // Daylight
    const bluetooth = { requestDevice: vi.fn().mockResolvedValue(sim.device) };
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

    // Read-Only Lock is ON; no U-mode guard yet and no JSON download yet
    expect(harness.container.textContent).toContain('Read-Only Lock On');
    expect(harness.container.textContent).not.toContain('Save U1/U2/U3 on the camera');
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);

    // 1. Click "Snapshot All 3 Slots" while Read-Only Lock is ON -> 0 writes, saves all 3 slots, enables JSON download
    await harness.clickButton('Snapshot All 3 Slots');
    await flushMicrotasks();

    expect(sim.shootingWriteCount()).toBe(0);
    expect(harness.container.textContent).toContain('Read-Only Lock On');
    expect(harness.container.textContent).toContain('Saved read-only snapshot of Custom 1-3 and global WB (Daylight) (3 new backups).');
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(1);
    expect(harness.findButtons('Restore Selected Custom 3')).toHaveLength(1);

    // Verify backups exist for Custom 1, 2, and 3 in localStorage
    const stored = JSON.parse(harness.localStorage.getItem('colorful.gr4.backups.v2') ?? '[]') as { slot: number }[];
    expect(stored.map(r => r.slot).sort()).toEqual([1, 2, 3]);

    // 2. Unlock, confirm, and write Custom 3 -> U1/U2/U3 Save Settings guard banner appears & stale JSON download clears
    vi.stubGlobal('confirm', vi.fn(() => true));
    await harness.clickButton('Read-Only Lock On');
    await flushMicrotasks();
    expect(harness.container.textContent).toContain('Read-Only Lock Off');

    await harness.clickButton('Write Custom 3');
    await flushMicrotasks();

    expect(sim.shootingWriteCount()).toBeGreaterThan(0);
    expect(harness.container.textContent).toContain('Save U1/U2/U3 on the camera before turning the mode dial');
    expect(harness.container.textContent).toContain('Menu -> Save Settings -> U1 / U2 / U3');
    // Pre-write 3-slot JSON bundle must be cleared after mutating the camera!
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);

    // 3. Subsequent failed write clears the previous U-mode guard banner instead of leaving stale instructions
    sim.setFailNextWrite();
    await harness.clickButton('Read-Only Lock On');
    await flushMicrotasks();
    await harness.clickButton('Write Custom 3');
    await flushMicrotasks();
    expect(harness.container.textContent).not.toContain('Save U1/U2/U3 on the camera before turning the mode dial');

    // 4. Fresh 3-slot capture re-enables JSON download; failed recapture clears stale JSON bundle!
    await harness.clickButton('Snapshot All 3 Slots');
    await flushMicrotasks();
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(1);
    const failedRecaptureGate = sim.gateNextWbRead();
    await harness.clickButton('Snapshot All 3 Slots');
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);
    await React.act(async () => {
      failedRecaptureGate.reject(new Error('Incomplete WB read'));
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);
    expect(harness.container.textContent).toContain('Incomplete WB read');

    // Read-Only Diagnostic also clears stale JSON bundle after a fresh capture
    await harness.clickButton('Snapshot All 3 Slots');
    await flushMicrotasks();
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(1);
    await harness.clickButton('Read-Only Diagnostic');
    await flushMicrotasks();
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);

    // 5. Verified write + Snapshot All 3 Slots followed by 2x Reconnect Check clears both U-mode guard & JSON bundle
    vi.useFakeTimers();
    await harness.clickButton('Read-Only Lock On');
    await flushMicrotasks();
    await harness.clickButton('Write Custom 3');
    await flushMicrotasks();
    expect(harness.container.textContent).toContain('Save U1/U2/U3 on the camera before turning the mode dial');
    await harness.clickButton('Snapshot All 3 Slots');
    await flushMicrotasks();
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(1);

    await harness.clickButton('2x Reconnect Check');
    await React.act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await flushMicrotasks();
    expect(harness.container.textContent).not.toContain('Save U1/U2/U3 on the camera before turning the mode dial');
    expect(harness.findButtons('Download 3-Slot JSON')).toHaveLength(0);
  });
});
