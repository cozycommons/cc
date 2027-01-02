import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import {
  Activity,
  AlertTriangle,
  Bluetooth,
  Camera,
  Download,
  Lock,
  RefreshCw,
} from 'lucide-react';
import {
  GR4_BLE_SHOOTING_SERVICE,
  type Gr4BleSlotNumber,
  encodeGr4BleSlot,
  encodeGr4BleWhiteBalance,
  type DecodedGr4BleSlot,
} from '../../../src/core/ble.ts';
import { CAMERAS, type RecipeV1 } from '../../../src/core/recipeV1.ts';
import {
  Gr4Session, confirmation, describeBackup, gr4DeviceOptions, listBackups, loadBackup,
  type CameraBackupBundleV1, type Gr4Device, type SlotAction, type SlotBackupListing, type SlotBackupRecord,
} from '../../../src/core/bleSession.ts';

interface WebBluetoothNavigator extends Navigator {
  bluetooth?: { requestDevice(options: typeof gr4DeviceOptions): Promise<Gr4Device> };
}

interface WebBlePanelProps {
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
}

const EMPTY_LISTING: SlotBackupListing = { matched: [], otherDevice: [] };

const activeDeviceOwner = new WeakMap<Gr4Device, symbol>();

function claimDeviceOwner(device: Gr4Device): symbol {
  const token = Symbol('gr4-ble-owner');
  activeDeviceOwner.set(device, token);
  return token;
}

function isDeviceOwner(device: Gr4Device, token: symbol): boolean {
  return activeDeviceOwner.get(device) === token;
}

function releaseDeviceOwner(device: Gr4Device, token: symbol): boolean {
  if (activeDeviceOwner.get(device) !== token) return false;
  activeDeviceOwner.delete(device);
  return true;
}

function releaseAndDisconnectIfUnclaimedOrOwner(device: Gr4Device, token: symbol): void {
  const currentOwner = activeDeviceOwner.get(device);
  if (currentOwner !== undefined && currentOwner !== token) {
    return;
  }
  if (currentOwner === token) {
    activeDeviceOwner.delete(device);
  }
  device.gatt?.disconnect();
}

export type CameraWbReadbackState =
  | { readonly kind: 'disconnected' }
  | { readonly kind: 'refreshing' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'ready'; readonly value: string };

export function formatCameraWbReadback(state: CameraWbReadbackState): string {
  switch (state.kind) {
    case 'disconnected':
      return 'Not connected';
    case 'refreshing':
      return 'Refreshing…';
    case 'unavailable':
      return 'Readback unavailable';
    case 'ready':
      return state.value;
  }
}

export function WebBlePanel({ recipe, onNotify }: WebBlePanelProps) {
  const bluetooth = typeof navigator === 'undefined' ? undefined : (navigator as WebBluetoothNavigator).bluetooth;
  const [session, setSession] = useState<Gr4Session | null>(null);
  const [locked, setLocked] = useState(true);
  const [slot, setSlot] = useState<Gr4BleSlotNumber>(3);
  const [backupLists, setBackupLists] = useState<Partial<Record<Gr4BleSlotNumber, SlotBackupListing>>>({});
  const [selectedBackupIds, setSelectedBackupIds] = useState<Partial<Record<Gr4BleSlotNumber, string>>>({});
  const [result, setResult] = useState<{ message: string; error: boolean } | null>(null);
  const connectedName = session && (session.device.name || 'Ricoh GR IV');
  const device = session?.device;

  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const opRunIdRef = useRef(0);
  const sessionRef = useRef<Gr4Session | null>(null);
  const sessionEpochRef = useRef(0);
  const snapshotSeqRef = useRef(0);
  const ownedRef = useRef<{ readonly device: Gr4Device; readonly token: symbol } | null>(null);
  const discoveryListenerRef = useRef<{ readonly device: Gr4Device; readonly listener: () => void } | null>(null);

  const [slots, setSlots] = useState<readonly DecodedGr4BleSlot[]>([]);
  const [wbState, setWbState] = useState<CameraWbReadbackState>({ kind: 'disconnected' });
  const [lastBundle, setLastBundle] = useState<CameraBackupBundleV1 | null>(null);
  const [showUModeGuard, setShowUModeGuard] = useState(false);
  const [logs, setLogs] = useState<readonly string[]>([
    'Read-Only Lock is on. Unlocking registers Colorful with the camera.',
  ]);

  const appendLog = (entry: string) => {
    if (!mountedRef.current) return;
    const stamp = new Date().toTimeString().slice(0, 8);
    setLogs((prev) => [`[${stamp}] ${entry}`, ...prev].slice(0, 14));
  };

  const clearSessionState = () => {
    if (!mountedRef.current) return;
    setSession(null);
    setLocked(true);
    setBackupLists({});
    setSelectedBackupIds({});
    setSlots([]);
    setWbState({ kind: 'disconnected' });
    setLastBundle(null);
    setShowUModeGuard(false);
  };

  const detachDiscoveryListener = () => {
    const active = discoveryListenerRef.current;
    if (!active) return;
    discoveryListenerRef.current = null;
    active.device.removeEventListener?.('gattserverdisconnected', active.listener);
  };

  const invalidateActiveSession = () => {
    const active = sessionRef.current;
    sessionRef.current = null;
    active?.invalidate();
  };

  const handleUnexpectedDisconnect = (targetDevice: Gr4Device, expectedEpoch: number, token: symbol) => {
    if (!mountedRef.current || sessionEpochRef.current !== expectedEpoch) return;
    detachDiscoveryListener();
    invalidateActiveSession();
    if (ownedRef.current?.token === token) {
      ownedRef.current = null;
    }
    releaseDeviceOwner(targetDevice, token);
    sessionEpochRef.current += 1;
    snapshotSeqRef.current += 1;
    opRunIdRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    clearSessionState();
    const message = 'Camera disconnected unexpectedly. Reconnect to inspect or write slots.';
    setResult({ message, error: true });
    appendLog(message);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
      snapshotSeqRef.current += 1;
      opRunIdRef.current += 1;
      detachDiscoveryListener();
      const activeSession = sessionRef.current;
      sessionRef.current = null;
      activeSession?.invalidate();
      const owned = ownedRef.current;
      ownedRef.current = null;
      if (owned && releaseDeviceOwner(owned.device, owned.token)) {
        owned.device.gatt?.disconnect();
      }
    };
  }, []);

  useEffect(() => {
    if (!busy) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [busy]);

  const refreshBackups = (targetDevice: Gr4Device) => {
    const lists: Partial<Record<Gr4BleSlotNumber, SlotBackupListing>> = {};
    const defaults: Partial<Record<Gr4BleSlotNumber, string>> = {};
    for (const number of [1, 2, 3] as const) {
      try {
        const listing = listBackups(localStorage, targetDevice, number);
        lists[number] = listing;
        const primary = loadBackup(localStorage, targetDevice, number);
        if (primary) defaults[number] = primary.id;
      } catch {
        appendLog(`Cannot load backups for Custom ${number}.`);
      }
    }
    setBackupLists(lists);
    setSelectedBackupIds((prev) => {
      const next: Partial<Record<Gr4BleSlotNumber, string>> = {};
      for (const number of [1, 2, 3] as const) {
        const listing = lists[number] ?? EMPTY_LISTING;
        const all = [...listing.matched, ...listing.otherDevice];
        const prevId = prev[number];
        if (prevId && all.some(item => item.id === prevId)) {
          next[number] = prevId;
        } else if (defaults[number]) {
          next[number] = defaults[number];
        }
      }
      return next;
    });
  };

  const isGr4 = recipe.camera === 'ricoh-gr4';

  const encoded = useMemo(() => {
    if (!isGr4) return null;
    try {
      return encodeGr4BleSlot(recipe);
    } catch {
      return null;
    }
  }, [recipe, isGr4]);

  const wbPlan = useMemo(() => encodeGr4BleWhiteBalance(recipe), [recipe]);

  const run = async (operation: () => Promise<void>) => {
    const runId = opRunIdRef.current + 1;
    opRunIdRef.current = runId;
    busyRef.current = true;
    setBusy(true);
    setResult(null);
    try {
      await operation();
    } catch (error) {
      if (!mountedRef.current || opRunIdRef.current !== runId) return;
      const message = error instanceof Error ? error.message : String(error);
      appendLog(message);
      setResult({ message, error: true });
    } finally {
      if (mountedRef.current && opRunIdRef.current === runId) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const connectAndAttach = async (
    targetDevice: Gr4Device,
    epoch: number,
  ): Promise<{ readonly session: Gr4Session; readonly ownerToken: symbol } | null> => {
    if (!targetDevice.gatt) throw new Error('Camera GATT server unavailable.');
    const prior = sessionRef.current;
    sessionRef.current = null;
    prior?.invalidate();
    detachDiscoveryListener();

    const ownerToken = claimDeviceOwner(targetDevice);
    ownedRef.current = { device: targetDevice, token: ownerToken };

    if (!targetDevice.gatt.connected) {
      try {
        await targetDevice.gatt.connect();
      } catch (error) {
        if (ownedRef.current?.token === ownerToken) {
          ownedRef.current = null;
        }
        releaseDeviceOwner(targetDevice, ownerToken);
        if (!mountedRef.current || sessionEpochRef.current !== epoch) {
          return null;
        }
        throw error;
      }
    }

    if (!mountedRef.current || sessionEpochRef.current !== epoch || !isDeviceOwner(targetDevice, ownerToken)) {
      if (ownedRef.current?.token === ownerToken) {
        ownedRef.current = null;
      }
      releaseAndDisconnectIfUnclaimedOrOwner(targetDevice, ownerToken);
      return null;
    }

    // Attach temporary discovery-phase listener immediately after GATT connects and before getPrimaryService.
    const onDiscoveryDisconnect = () => handleUnexpectedDisconnect(targetDevice, epoch, ownerToken);
    discoveryListenerRef.current = { device: targetDevice, listener: onDiscoveryDisconnect };
    targetDevice.addEventListener?.('gattserverdisconnected', onDiscoveryDisconnect);

    if (!targetDevice.gatt.connected) {
      handleUnexpectedDisconnect(targetDevice, epoch, ownerToken);
      return null;
    }

    let current: Gr4Session;
    try {
      current = await Gr4Session.connect(targetDevice, () =>
        handleUnexpectedDisconnect(targetDevice, epoch, ownerToken),
      );
    } catch (error) {
      targetDevice.removeEventListener?.('gattserverdisconnected', onDiscoveryDisconnect);
      if (discoveryListenerRef.current?.listener === onDiscoveryDisconnect) {
        discoveryListenerRef.current = null;
      }
      if (ownedRef.current?.token === ownerToken) {
        ownedRef.current = null;
      }
      releaseAndDisconnectIfUnclaimedOrOwner(targetDevice, ownerToken);
      if (!mountedRef.current || sessionEpochRef.current !== epoch) {
        return null;
      }
      throw error;
    }

    // Hand off cleanly from the discovery-phase listener to Gr4Session's own disconnect listener.
    targetDevice.removeEventListener?.('gattserverdisconnected', onDiscoveryDisconnect);
    if (discoveryListenerRef.current?.listener === onDiscoveryDisconnect) {
      discoveryListenerRef.current = null;
    }

    if (!mountedRef.current || sessionEpochRef.current !== epoch || !isDeviceOwner(targetDevice, ownerToken)) {
      current.invalidate();
      if (ownedRef.current?.token === ownerToken) {
        ownedRef.current = null;
      }
      releaseAndDisconnectIfUnclaimedOrOwner(targetDevice, ownerToken);
      return null;
    }

    if (!targetDevice.gatt.connected || current.isInvalidated()) {
      current.invalidate();
      handleUnexpectedDisconnect(targetDevice, epoch, ownerToken);
      return null;
    }

    sessionRef.current = current;
    return { session: current, ownerToken };
  };

  const readSnapshot = async (current: Gr4Session, epoch: number, ownerToken: symbol) => {
    if (!mountedRef.current || epoch !== sessionEpochRef.current || current.isInvalidated()) return;
    const seq = snapshotSeqRef.current + 1;
    snapshotSeqRef.current = seq;
    setLastBundle(null);
    setWbState({ kind: 'refreshing' });
    try {
      const snapshot = await current.snapshot();
      if (!mountedRef.current || epoch !== sessionEpochRef.current || seq !== snapshotSeqRef.current) return;
      if (current.isInvalidated() || !current.device.gatt?.connected) {
        handleUnexpectedDisconnect(current.device, epoch, ownerToken);
        return;
      }
      setSlots(snapshot.slots);
      setWbState({ kind: 'ready', value: snapshot.wb });
      appendLog(`Read Custom 1–3 and white balance (${snapshot.wb}).`);
    } catch (error) {
      if (!mountedRef.current || epoch !== sessionEpochRef.current || seq !== snapshotSeqRef.current) return;
      if (current.isInvalidated() || !current.device.gatt?.connected) {
        handleUnexpectedDisconnect(current.device, epoch, ownerToken);
        return;
      }
      setWbState({ kind: 'unavailable' });
      throw error;
    }
  };

  const handleConnect = async () => {
    if (!bluetooth) return;
    const epoch = sessionEpochRef.current + 1;
    sessionEpochRef.current = epoch;
    snapshotSeqRef.current += 1;
    const selected = await bluetooth.requestDevice(gr4DeviceOptions);
    if (!mountedRef.current || sessionEpochRef.current !== epoch) return;
    const attached = await connectAndAttach(selected, epoch);
    if (!attached || !mountedRef.current || sessionEpochRef.current !== epoch) return;
    const { session: current, ownerToken } = attached;
    setSession(current);
    setLocked(true);
    setSlots([]);
    setWbState({ kind: 'refreshing' });
    refreshBackups(selected);
    await readSnapshot(current, epoch, ownerToken);
    if (
      !mountedRef.current ||
      sessionEpochRef.current !== epoch ||
      current.isInvalidated() ||
      !selected.gatt?.connected
    ) {
      return;
    }
    onNotify('Connected to the GR IV with Read-Only Lock on.');
  };

  const handleSnapshotAllSlots = async () => {
    const opSession = sessionRef.current;
    const ownerToken = ownedRef.current?.token;
    if (!opSession || !ownerToken) return;
    const opEpoch = sessionEpochRef.current;
    if (!mountedRef.current || opSession.isInvalidated()) return;
    const seq = snapshotSeqRef.current + 1;
    snapshotSeqRef.current = seq;
    setLastBundle(null);
    setWbState({ kind: 'refreshing' });
    try {
      const captured = await opSession.captureAllSlotBackups(localStorage);
      if (!mountedRef.current || opEpoch !== sessionEpochRef.current || seq !== snapshotSeqRef.current) return;
      if (opSession.isInvalidated() || !opSession.device.gatt?.connected) {
        handleUnexpectedDisconnect(opSession.device, opEpoch, ownerToken);
        return;
      }
      setSlots(captured.slots);
      setWbState({ kind: 'ready', value: captured.wb });
      setLastBundle(captured.bundle);
      refreshBackups(opSession.device);
      const summary = captured.addedCount > 0
        ? `Saved read-only snapshot of Custom 1-3 and global WB (${captured.wb}) (${captured.addedCount} new backup${captured.addedCount === 1 ? '' : 's'}).`
        : `Read Custom 1-3 and global WB (${captured.wb}); all 3 slots already match your latest saved backup.`;
      setResult({ message: summary, error: false });
      appendLog(summary);
      onNotify(summary);
    } catch (error) {
      if (!mountedRef.current || opEpoch !== sessionEpochRef.current || seq !== snapshotSeqRef.current) return;
      if (opSession.isInvalidated() || !opSession.device.gatt?.connected) {
        handleUnexpectedDisconnect(opSession.device, opEpoch, ownerToken);
        return;
      }
      setWbState({ kind: 'unavailable' });
      throw error;
    }
  };

  const handleDownloadBundle = () => {
    if (!lastBundle || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const stamp = lastBundle.capturedAt.replace(/[:.]/g, '-');
    const filename = `gr4-slots-${stamp}.json`;
    const blob = new Blob([`${JSON.stringify(lastBundle, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      appendLog(`Downloaded 3-slot backup bundle (${filename}).`);
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  const handleDisconnect = () => {
    sessionEpochRef.current += 1;
    snapshotSeqRef.current += 1;
    opRunIdRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    detachDiscoveryListener();
    const activeSession = sessionRef.current;
    sessionRef.current = null;
    activeSession?.invalidate();
    const owned = ownedRef.current;
    ownedRef.current = null;
    clearSessionState();
    setResult(null);
    if (owned && releaseDeviceOwner(owned.device, owned.token)) {
      owned.device.gatt?.disconnect();
    }
    appendLog('Disconnected from camera.');
  };

  const handleReconnectCheck = async () => {
    const targetDevice = device;
    if (!targetDevice?.gatt) return;
    const activeEpoch = sessionEpochRef.current + 1;
    sessionEpochRef.current = activeEpoch;
    snapshotSeqRef.current += 1;
    invalidateActiveSession();
    setLocked(true);
    setSlots([]);
    setWbState({ kind: 'refreshing' });
    setLastBundle(null);
    setShowUModeGuard(false);
    try {
      for (let round = 1; round <= 2; round += 1) {
        if (!mountedRef.current || sessionEpochRef.current !== activeEpoch) return;
        setSlots([]);
        setWbState({ kind: 'refreshing' });
        invalidateActiveSession();
        detachDiscoveryListener();
        const owned = ownedRef.current;
        if (owned && owned.device === targetDevice) {
          ownedRef.current = null;
          if (releaseDeviceOwner(owned.device, owned.token)) {
            owned.device.gatt?.disconnect();
          }
        } else {
          targetDevice.gatt.disconnect();
        }
        await new Promise((resolve) => window.setTimeout(resolve, 450));
        if (!mountedRef.current || sessionEpochRef.current !== activeEpoch) return;
        const attached = await connectAndAttach(targetDevice, activeEpoch);
        if (!attached || !mountedRef.current || sessionEpochRef.current !== activeEpoch) return;
        const { session: current, ownerToken } = attached;
        setSession(current);
        await readSnapshot(current, activeEpoch, ownerToken);
        if (
          !mountedRef.current ||
          sessionEpochRef.current !== activeEpoch ||
          current.isInvalidated() ||
          !targetDevice.gatt.connected
        ) {
          return;
        }
        appendLog(`Reconnect pass ${round}/2 succeeded (read-only).`);
      }
      if (!mountedRef.current || sessionEpochRef.current !== activeEpoch) return;
      onNotify('2x read-only reconnect check passed.');
    } catch (error) {
      if (!mountedRef.current || sessionEpochRef.current !== activeEpoch) {
        return;
      }
      detachDiscoveryListener();
      invalidateActiveSession();
      const owned = ownedRef.current;
      if (owned && owned.device === targetDevice) {
        ownedRef.current = null;
        if (releaseDeviceOwner(owned.device, owned.token)) {
          owned.device.gatt?.disconnect();
        }
      }
      sessionEpochRef.current += 1;
      snapshotSeqRef.current += 1;
      clearSessionState();
      throw error;
    }
  };

  const toggleLock = async () => {
    if (!session) return;
    const opEpoch = sessionEpochRef.current;
    if (locked) {
      try {
        await session.unlock((msg) => {
          if (!mountedRef.current || sessionEpochRef.current !== opEpoch) return;
          appendLog(msg);
        });
      } catch (error) {
        if (!mountedRef.current || sessionEpochRef.current !== opEpoch) return;
        throw error;
      }
      if (!mountedRef.current || sessionEpochRef.current !== opEpoch) return;
      setLocked(false);
    } else {
      session.lock();
      setLocked(true);
    }
  };

  const apply = async (action: SlotAction) => {
    if (!session || locked || !window.confirm(confirmation(slot, action))) return;
    const opEpoch = sessionEpochRef.current;
    const opSession = session;
    const ownerToken = ownedRef.current?.token;
    if (!ownerToken) return;
    setLocked(true);
    await run(async () => {
      if (!mountedRef.current || sessionEpochRef.current !== opEpoch || opSession.isInvalidated()) return;
      setShowUModeGuard(false);
      setLastBundle(null);
      setSlots([]);
      setWbState({ kind: 'refreshing' });
      let report: Awaited<ReturnType<Gr4Session['apply']>>;
      try {
        report = await opSession.apply(slot, action, localStorage, (savedRecord) => {
          if (!mountedRef.current || sessionEpochRef.current !== opEpoch || opSession.isInvalidated()) return;
          refreshBackups(opSession.device);
          setSelectedBackupIds((prev) => ({ ...prev, [slot]: savedRecord.id }));
          appendLog(`Backed up Custom ${slot} and global white balance.`);
        });
      } catch (error) {
        if (!mountedRef.current || sessionEpochRef.current !== opEpoch) return;
        if (opSession.isInvalidated() || !opSession.device.gatt?.connected) {
          handleUnexpectedDisconnect(opSession.device, opEpoch, ownerToken);
          return;
        }
        setWbState({ kind: 'unavailable' });
        throw error;
      }
      if (!mountedRef.current || sessionEpochRef.current !== opEpoch || opSession.isInvalidated()) return;
      refreshBackups(opSession.device);
      const { data, name, wb } = report.fields;
      const mode = report.wbWritten ? 'white balance' : 'white balance (unchanged expected)';
      const warningText = report.warning ? ` Warning: ${report.warning}` : '';
      const message = `Custom ${slot} ${action.kind} ${report.verified ? 'verified' : 'failed verification'}. Data: ${data}. Name: ${name}. Global ${mode}: ${wb}.${warningText}`;
      setResult({ message, error: !report.verified });
      setShowUModeGuard(report.verified);
      appendLog(message);
      await readSnapshot(opSession, opEpoch, ownerToken).catch(() => {
        if (!mountedRef.current || sessionEpochRef.current !== opEpoch) return;
        appendLog('Could not refresh the camera snapshot.');
      });
    });
  };

  const writeAction: SlotAction = { kind: 'write', recipe };
  const slotListing = backupLists[slot] ?? EMPTY_LISTING;
  const selectedBackupId = selectedBackupIds[slot] ?? '';
  const selectedMatched: SlotBackupRecord | undefined = slotListing.matched.find(item => item.id === selectedBackupId);
  const selectedOther: SlotBackupRecord | undefined = slotListing.otherDevice.find(item => item.id === selectedBackupId);
  const selectedBackup = selectedMatched ?? selectedOther ?? null;
  const restoreAction: SlotAction | null = selectedBackup
    ? {
        kind: 'restore',
        backup: selectedBackup,
        fromOtherDevice: Boolean(selectedOther),
        deviceName: selectedBackup.deviceName,
        savedAt: selectedBackup.savedAt,
      }
    : null;

  const formatBackupOption = (record: SlotBackupRecord) => {
    const info = describeBackup(slot, record);
    const stamp = record.savedAt.length > 19 ? record.savedAt.slice(0, 19).replace('T', ' ') : record.savedAt;
    const tag = record.pending ? ' [pre-failure original]' : '';
    return `${info.slotName} (${info.lookName}, ${info.wbLabel}) — ${record.deviceName} · ${stamp}${tag}`;
  };

  return (
    <article className="cf-card cf-ble-card" aria-label="Ricoh GR IV Web Bluetooth">
      <div className="cf-card-head">
        <div className="cf-toolbar-group">
          <Bluetooth size={16} aria-hidden="true" />
          <h2 className="cf-card-name">GR IV Web Bluetooth</h2>
        </div>
        <Button className="cf-btn cf-btn-sm" disabled={!session || busy} aria-pressed={locked}
          onClick={() => run(toggleLock)}>
          <Lock size={12} aria-hidden="true" />
          Read-Only Lock {locked ? 'On' : 'Off'}
        </Button>
      </div>

      {!bluetooth && (
        <div className="cf-compat-box" role="status" style={{ marginTop: 12 }}>
          <div className="cf-toolbar-group">
            <AlertTriangle size={14} aria-hidden="true" />
            <strong>Web Bluetooth unavailable in this browser</strong>
          </div>
          <span>
            iOS Safari does not expose <code>navigator.bluetooth</code>. Open{' '}
            <code>https://colorful.cozycommons.dev</code> in iOS C. Browser, Bluefy, or Desktop Chrome/Edge over HTTPS.
            Pre-computed 56-byte payloads and manual WB cheat cards remain ready below.
          </span>
        </div>
      )}

      {!isGr4 && (
        <div className="cf-compat-box" role="status" style={{ marginTop: 12 }}>
          <span>
            Active recipe targets <strong>{CAMERAS[recipe.camera].label}</strong>. Translate it to{' '}
            <strong>Ricoh GR IV</strong> in Studio to upload over BLE.
          </span>
        </div>
      )}

      <div className="cf-ble-controls">
        <p className="cf-muted-copy" style={{ margin: 0 }}>
          Connect to inspect slots. Turning off the lock registers Colorful and allows one confirmed write or restore. Backups are saved as an append-only history in this browser; if Chrome assigns a new camera ID after restart, select an earlier session backup explicitly below.
        </p>

        <div className="cf-toolbar-group">
          {!connectedName ? (
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-primary"
              disabled={!bluetooth || busy}
              onClick={() => void run(handleConnect)}
            >
              <Bluetooth size={14} aria-hidden="true" />
              Connect GR IV
            </button>
          ) : (
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              disabled={busy}
              onClick={handleDisconnect}
            >
              Disconnect ({connectedName})
            </button>
          )}

          <button
            type="button"
            className="cf-btn cf-btn-sm"
            disabled={!connectedName || busy}
            onClick={() => {
              const ownerToken = ownedRef.current?.token;
              if (session && ownerToken) {
                setLastBundle(null);
                void run(() => readSnapshot(session, sessionEpochRef.current, ownerToken));
              }
            }}
          >
            <Activity size={14} aria-hidden="true" />
            Read-Only Diagnostic
          </button>

          <button
            type="button"
            className="cf-btn cf-btn-sm"
            disabled={!connectedName || busy}
            onClick={() => void run(handleSnapshotAllSlots)}
          >
            <Camera size={14} aria-hidden="true" />
            Snapshot All 3 Slots
          </button>

          {lastBundle && connectedName && (
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              disabled={busy}
              onClick={handleDownloadBundle}
            >
              <Download size={14} aria-hidden="true" />
              Download 3-Slot JSON
            </button>
          )}

          <button
            type="button"
            className="cf-btn cf-btn-sm"
            disabled={!connectedName || busy}
            onClick={() => void run(handleReconnectCheck)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            2x Reconnect Check
          </button>
        </div>
      </div>

      <div className="cf-ble-slot-row">
        <div className="cf-toolbar-group" role="group" aria-label="Target slot">
          {([1, 2, 3] as const).map(number => (
            <Button key={number} className="cf-camera-btn" disabled={busy}
              aria-pressed={slot === number} onClick={() => setSlot(number)}>
              Custom {number}
            </Button>
          ))}
        </div>
        <div className="cf-toolbar-group">
          <Button className="cf-btn cf-btn-sm" disabled={!session || busy || locked || !encoded}
            data-agent-confirm={confirmation(slot, writeAction)} onClick={() => apply(writeAction)}>
            Write Custom {slot}
          </Button>
          {restoreAction && (
            <Button className="cf-btn cf-btn-sm" disabled={!session || busy || locked}
              data-agent-confirm={confirmation(slot, restoreAction)} onClick={() => apply(restoreAction)}>
              Restore Selected Custom {slot}
            </Button>
          )}
        </div>
      </div>

      {session && (slotListing.matched.length > 0 || slotListing.otherDevice.length > 0) && (
        <div className="cf-ble-subpanel" style={{ marginTop: 10 }}>
          <label className="cf-muted-copy" htmlFor={`ble-backup-select-${slot}`} style={{ display: 'block', marginBottom: 6 }}>
            Saved backups for Custom {slot}
            {slotListing.matched.length === 0 && slotListing.otherDevice.length > 0
              ? ' — no backup matches this browser session ID; pick one explicitly below if Chrome restarted:'
              : ':'}
          </label>
          <select
            id={`ble-backup-select-${slot}`}
            className="cf-select"
            value={selectedBackupId}
            disabled={busy}
            onChange={(event) => setSelectedBackupIds((prev) => ({ ...prev, [slot]: event.target.value }))}
          >
            {slotListing.matched.length === 0 && (
              <option value="">Select a saved backup to restore…</option>
            )}
            {slotListing.matched.length > 0 && (
              <optgroup label="This camera session">
                {slotListing.matched.map(record => (
                  <option key={record.id} value={record.id}>{formatBackupOption(record)}</option>
                ))}
              </optgroup>
            )}
            {slotListing.otherDevice.length > 0 && (
              <optgroup label="Other browser sessions / camera IDs (explicit choice)">
                {slotListing.otherDevice.map(record => (
                  <option key={record.id} value={record.id}>{formatBackupOption(record)}</option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
      )}

      {result && (
        <div className={result.error ? 'cf-compat-box is-error' : 'cf-status-banner'} role="status">
          {result.message}
        </div>
      )}

      {showUModeGuard && (
        <div className="cf-compat-box" role="status" data-testid="u-mode-save-guard" style={{ marginTop: 10 }}>
          <div className="cf-toolbar-group" style={{ justifyContent: 'space-between', width: '100%' }}>
            <div className="cf-toolbar-group">
              <AlertTriangle size={14} aria-hidden="true" />
              <strong>Save U1/U2/U3 on the camera before turning the mode dial</strong>
            </div>
            <button
              type="button"
              className="cf-btn cf-btn-sm"
              onClick={() => setShowUModeGuard(false)}
            >
              Dismiss
            </button>
          </div>
          <span>
            Custom 1-3 slots persist globally across modes, but white balance and the active look revert when you switch{' '}
            <code>U1 &lt;-&gt; U2</code> unless saved. On the GR IV:{' '}
            <strong>Menu -&gt; Save Settings -&gt; U1 / U2 / U3</strong>.
          </span>
        </div>
      )}

      <div className="cf-ble-grid">
        <div className="cf-ble-subpanel">
          <h3 className="cf-section-title">Manual WB &amp; Shift Cheat Card</h3>
          <table className="cf-menu-table">
            <tbody>
              <tr>
                <td>BLE WB Mode Byte</td>
                <td>{wbPlan.wbByte !== null ? `${recipe.wb.mode} (0x${wbPlan.wbByte.toString(16).padStart(2, '0')})` : 'Manual only'}</td>
              </tr>
              <tr>
                <td>Camera WB Readback</td>
                <td>{formatCameraWbReadback(wbState)}</td>
              </tr>
              <tr>
                <td>Shooting Service UUID</td>
                <td>{GR4_BLE_SHOOTING_SERVICE.slice(0, 18)}...</td>
              </tr>
            </tbody>
          </table>
          {wbPlan.manualSteps.length > 0 ? (
            <ul className="cf-ble-notes">
              {wbPlan.manualSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          ) : (
            <p className="cf-muted-copy">No extra manual WB steps required for this recipe.</p>
          )}
          {encoded && encoded.skipped.length > 0 && (
            <ul className="cf-ble-notes">
              {encoded.skipped.map((note) => (
                <li key={note}>Not carried in BLE slot: {note}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="cf-ble-subpanel">
          <h3 className="cf-section-title">
            {slots.length > 0 ? 'Camera Custom 1-3 Snapshot' : '56-Byte GR IV Slot Payload'}
          </h3>
          {slots.length > 0 ? (
            <table className="cf-menu-table">
              <tbody>
                {slots.map((slot) => (
                  <tr key={slot.number}>
                    <td>Custom {slot.number}</td>
                    <td>
                      {slot.name || '(Unnamed)'} · {slot.look}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : encoded ? (
            <>
              <div className="cf-muted-copy">
                Header <code>01 00 {encoded.lookId.toString(16).padStart(2, '0')} {encoded.paramCount.toString(16).padStart(2, '0')}</code> ·{' '}
                {encoded.paramCount} params · 56 bytes
              </div>
              <pre className="cf-code-block" style={{ maxHeight: 110 }}>
                {encoded.hex.match(/.{1,16}/g)?.join('\n')}
              </pre>
            </>
          ) : (
            <p className="cf-muted-copy">Switch or translate recipe to Ricoh GR IV to preview 56-byte BLE payload.</p>
          )}
        </div>
      </div>

      <details className="cf-ble-log-details">
        <summary>BLE Activity Log ({logs.length})</summary>
        <pre className="cf-code-block" style={{ maxHeight: 140 }}>
          {logs.join('\n')}
        </pre>
      </details>
    </article>
  );
}
