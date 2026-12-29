import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bluetooth,
  CheckCircle2,
  Lock,
  RefreshCw,
  ShieldAlert,
  Unlock,
  Upload,
} from 'lucide-react';
import {
  GR4_BLE_CLIENT_NAME,
  GR4_BLE_DEVICE_NAME,
  GR4_BLE_SHOOTING_SERVICE,
  GR4_BLE_SLOT_DATA,
  GR4_BLE_SLOT_NAMES,
  GR4_BLE_WHITE_BALANCE,
  bytesToHex,
  decodeGr4BleSlot,
  describeGr4BleWbByte,
  encodeGr4BleSlot,
  encodeGr4BleWhiteBalance,
  verifyGr4BleReadback,
  type DecodedGr4BleSlot,
  type Gr4BleSlotNumber,
} from '../../../src/core/ble.ts';
import { CAMERAS, type RecipeV1 } from '../../../src/core/recipeV1.ts';

interface WebBluetoothCharacteristicLike {
  readValue(): Promise<DataView>;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValue(value: BufferSource): Promise<void>;
}

interface WebBluetoothServiceLike {
  getCharacteristic(uuid: string): Promise<WebBluetoothCharacteristicLike>;
}

interface WebBluetoothGattLike {
  connected: boolean;
  connect(): Promise<WebBluetoothGattLike>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<WebBluetoothServiceLike>;
}

interface WebBluetoothDeviceLike {
  name?: string;
  gatt?: WebBluetoothGattLike;
}

interface WebBluetoothNavigator extends Navigator {
  bluetooth?: {
    requestDevice(options: {
      filters?: { namePrefix?: string; services?: string[] }[];
      acceptAllDevices?: boolean;
      optionalServices?: string[];
    }): Promise<WebBluetoothDeviceLike>;
  };
}

interface WebBlePanelProps {
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
}

function viewToBytes(view: DataView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}

async function writeCharacteristic(char: WebBluetoothCharacteristicLike, payload: Uint8Array): Promise<void> {
  const copy = new Uint8Array(payload);
  if (typeof char.writeValueWithResponse === 'function') {
    await char.writeValueWithResponse(copy);
  } else {
    await char.writeValue(copy);
  }
}

export function WebBlePanel({ recipe, onNotify }: WebBlePanelProps) {
  const bluetoothAvailable = typeof navigator !== 'undefined' && Boolean((navigator as WebBluetoothNavigator).bluetooth);
  const deviceRef = useRef<WebBluetoothDeviceLike | null>(null);

  const [readOnlyLock, setReadOnlyLock] = useState(true);
  const [selectedSlot, setSelectedSlot] = useState<Gr4BleSlotNumber>(3);
  const [connectedName, setConnectedName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [slots, setSlots] = useState<readonly DecodedGr4BleSlot[]>([]);
  const [cameraWb, setCameraWb] = useState<string | null>(null);
  const [verifyState, setVerifyState] = useState<{ ok: boolean; detail: string } | null>(null);
  const [logs, setLogs] = useState<readonly string[]>([
    'Read-Only Lock is ON by default. Connect a Ricoh GR IV to inspect Custom 1-3 safely.',
  ]);

  const appendLog = (entry: string) => {
    const stamp = new Date().toTimeString().slice(0, 8);
    setLogs((prev) => [`[${stamp}] ${entry}`, ...prev].slice(0, 14));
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

  const getShootingService = async (device: WebBluetoothDeviceLike): Promise<WebBluetoothServiceLike> => {
    if (!device.gatt) {
      throw new Error('Selected BLE device does not expose a GATT server.');
    }
    const gatt = device.gatt.connected ? device.gatt : await device.gatt.connect();
    return gatt.getPrimaryService(GR4_BLE_SHOOTING_SERVICE);
  };

  const readSnapshot = async (device: WebBluetoothDeviceLike): Promise<void> => {
    const service = await getShootingService(device);
    const readSlots: DecodedGr4BleSlot[] = [];
    for (const num of [1, 2, 3] as const) {
      const nameChar = await service.getCharacteristic(GR4_BLE_SLOT_NAMES[num]);
      const dataChar = await service.getCharacteristic(GR4_BLE_SLOT_DATA[num]);
      const nameBytes = viewToBytes(await nameChar.readValue());
      const dataBytes = viewToBytes(await dataChar.readValue());
      readSlots.push(decodeGr4BleSlot(num, nameBytes, dataBytes));
    }
    const wbChar = await service.getCharacteristic(GR4_BLE_WHITE_BALANCE);
    const wbBytes = viewToBytes(await wbChar.readValue());
    const wbRaw = wbBytes[0] ?? 0;
    const wbDesc = describeGr4BleWbByte(wbRaw);
    setSlots(readSlots);
    setCameraWb(`${wbDesc} (0x${wbRaw.toString(16).padStart(2, '0')})`);
    appendLog(`Read Custom 1-3 + WB (${wbDesc}) without writing.`);
  };

  const handleConnect = async () => {
    const bt = (navigator as WebBluetoothNavigator).bluetooth;
    if (!bt) {
      onNotify('Web Bluetooth is not available in this browser.');
      return;
    }
    setBusy(true);
    try {
      const device = await bt.requestDevice({
        filters: [{ namePrefix: 'GR_' }, { services: [GR4_BLE_SHOOTING_SERVICE] }],
        optionalServices: [GR4_BLE_SHOOTING_SERVICE, GR4_BLE_DEVICE_NAME],
      });
      if (!device.gatt) {
        throw new Error('Camera GATT server unavailable.');
      }
      await device.gatt.connect();
      deviceRef.current = device;
      setConnectedName(device.name || 'Ricoh GR IV');
      appendLog(`Connected to ${device.name || 'Ricoh GR IV'}.`);
      await readSnapshot(device);
      onNotify(`Connected to ${device.name || 'Ricoh GR IV'} (read-only snapshot loaded).`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      appendLog(`Connect failed: ${msg}`);
      onNotify(`Web Bluetooth: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = () => {
    deviceRef.current?.gatt?.disconnect();
    deviceRef.current = null;
    setConnectedName(null);
    appendLog('Disconnected from camera.');
  };

  const handleReadDiagnostic = async () => {
    const device = deviceRef.current;
    if (!device) {
      onNotify('Connect a Ricoh GR IV first.');
      return;
    }
    setBusy(true);
    try {
      await readSnapshot(device);
      onNotify('Read-only diagnostic complete (Custom 1-3 + WB).');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      appendLog(`Diagnostic read failed: ${msg}`);
      onNotify(`Diagnostic failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleReconnectCheck = async () => {
    const device = deviceRef.current;
    if (!device?.gatt) {
      onNotify('Connect a Ricoh GR IV first.');
      return;
    }
    setBusy(true);
    try {
      appendLog('Starting read-only 2x reconnect check...');
      for (let round = 1; round <= 2; round += 1) {
        device.gatt.disconnect();
        await new Promise((resolve) => window.setTimeout(resolve, 450));
        await device.gatt.connect();
        await readSnapshot(device);
        appendLog(`Reconnect pass ${round}/2 succeeded (read-only).`);
      }
      onNotify('2x read-only reconnect check passed.');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      appendLog(`2x reconnect check failed: ${msg}`);
      onNotify(`Reconnect check failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleWriteSlot = async () => {
    if (readOnlyLock) {
      onNotify('Disable Read-Only Lock before writing to a camera slot.');
      return;
    }
    if (!encoded) {
      onNotify('Only Ricoh GR IV recipes can be written over BLE.');
      return;
    }
    const device = deviceRef.current;
    if (!device) {
      onNotify('Connect a Ricoh GR IV first.');
      return;
    }

    const confirmText = selectedSlot === 1
      ? `Overwrite Custom 1 with "${recipe.name}" (${recipe.look.effect})? Custom 1 is often your primary camera preset.`
      : `Write "${recipe.name}" (${recipe.look.effect}) to Custom ${selectedSlot}?`;

    if (!window.confirm(confirmText)) {
      appendLog(`Write to Custom ${selectedSlot} cancelled by user.`);
      return;
    }

    setBusy(true);
    setVerifyState(null);
    try {
      const service = await getShootingService(device);

      // Register client name if exposed so camera keeps the bond alive
      try {
        const nameReg = await service.getCharacteristic(GR4_BLE_DEVICE_NAME);
        await writeCharacteristic(nameReg, new TextEncoder().encode(GR4_BLE_CLIENT_NAME));
      } catch {
        // Device name characteristic may live in control service; non-fatal if absent
      }

      const dataChar = await service.getCharacteristic(GR4_BLE_SLOT_DATA[selectedSlot]);
      const nameChar = await service.getCharacteristic(GR4_BLE_SLOT_NAMES[selectedSlot]);

      await writeCharacteristic(dataChar, encoded.data);
      await writeCharacteristic(nameChar, encoded.name);

      if (wbPlan.wbByte !== null) {
        const wbChar = await service.getCharacteristic(GR4_BLE_WHITE_BALANCE);
        await writeCharacteristic(wbChar, new Uint8Array([wbPlan.wbByte & 0xff]));
      }

      const readBackData = viewToBytes(await dataChar.readValue());
      const readBackName = viewToBytes(await nameChar.readValue());
      const verification = verifyGr4BleReadback(encoded.data, readBackData);
      const decoded = decodeGr4BleSlot(selectedSlot, readBackName, readBackData);

      setSlots((prev) => [
        ...prev.filter((s) => s.number !== selectedSlot),
        decoded,
      ].sort((a, b) => a.number - b.number));

      if (verification.ok) {
        const detail = `Custom ${selectedSlot} verified byte-for-byte (${encoded.paramCount} params, look "${decoded.look}").`;
        setVerifyState({ ok: true, detail });
        appendLog(`VERIFIED: ${detail}`);
        onNotify(detail);
      } else {
        const detail = `Read-back mismatch on Custom ${selectedSlot}: got ${bytesToHex(readBackData.slice(0, 12))}...`;
        setVerifyState({ ok: false, detail });
        appendLog(`MISMATCH: ${detail}`);
        onNotify(detail);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setVerifyState({ ok: false, detail: msg });
      appendLog(`Write failed: ${msg}`);
      onNotify(`BLE write failed: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="cf-card cf-ble-card" aria-label="Ricoh GR IV Web Bluetooth">
      <div className="cf-card-head">
        <div className="cf-toolbar-group">
          <Bluetooth size={16} aria-hidden="true" />
          <h2 className="cf-card-name">GR IV Web Bluetooth Uploader</h2>
        </div>
        <span className={`cf-badge ${readOnlyLock ? 'cf-badge-success' : 'cf-badge-warning'}`}>
          {readOnlyLock ? <Lock size={12} aria-hidden="true" /> : <Unlock size={12} aria-hidden="true" />}
          {readOnlyLock ? 'Read-Only Lock ON' : 'Writes Unlocked'}
        </span>
      </div>

      {!bluetoothAvailable && (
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
        <label className="cf-ble-lock-toggle">
          <input
            type="checkbox"
            checked={readOnlyLock}
            onChange={(event) => {
              const next = event.target.checked;
              setReadOnlyLock(next);
              appendLog(next ? 'Read-Only Lock enabled (writes blocked).' : 'Read-Only Lock disabled (writes allowed).');
            }}
          />
          <span>Read-Only Lock (default ON — prevents accidental slot writes)</span>
        </label>

        <div className="cf-toolbar-group">
          {!connectedName ? (
            <button
              type="button"
              className="cf-btn cf-btn-sm cf-btn-primary"
              disabled={!bluetoothAvailable || busy}
              onClick={() => void handleConnect()}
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
            onClick={() => void handleReadDiagnostic()}
          >
            <Activity size={14} aria-hidden="true" />
            Read-Only Diagnostic
          </button>

          <button
            type="button"
            className="cf-btn cf-btn-sm"
            disabled={!connectedName || busy}
            onClick={() => void handleReconnectCheck()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            2x Reconnect Check
          </button>
        </div>
      </div>

      <div className="cf-ble-slot-row">
        <div className="cf-filter-row" role="group" aria-label="Target Custom slot">
          {([1, 2, 3] as const).map((slotNum) => (
            <button
              key={slotNum}
              type="button"
              className="cf-camera-btn"
              style={{ padding: '0 12px' }}
              aria-pressed={selectedSlot === slotNum}
              onClick={() => setSelectedSlot(slotNum)}
            >
              Custom {slotNum}
              {slotNum === 1 ? ' (Guarded)' : ''}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`cf-btn cf-btn-sm ${selectedSlot === 1 ? 'cf-btn-danger' : 'cf-btn-primary'}`}
          disabled={readOnlyLock || !connectedName || !isGr4 || !encoded || busy}
          data-agent-confirm={
            selectedSlot === 1
              ? `Overwrite GR IV Custom 1 with "${recipe.name}"?`
              : `Write "${recipe.name}" to GR IV Custom ${selectedSlot}?`
          }
          onClick={() => void handleWriteSlot()}
        >
          {selectedSlot === 1 ? <ShieldAlert size={14} aria-hidden="true" /> : <Upload size={14} aria-hidden="true" />}
          Write Custom {selectedSlot} &amp; Verify
        </button>
      </div>

      {verifyState && (
        <div
          className={`cf-status-banner ${verifyState.ok ? '' : 'is-error'}`}
          style={{ marginTop: 12, marginBottom: 0 }}
          role="status"
        >
          <span className="cf-toolbar-group">
            <CheckCircle2 size={14} aria-hidden="true" />
            {verifyState.detail}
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
                <td>{cameraWb ?? 'Not connected'}</td>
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
