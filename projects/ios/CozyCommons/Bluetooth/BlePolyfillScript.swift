import Foundation
import WebKit

/// Generates the `WKUserScript` injected at `.atDocumentStart` to expose:
/// - `window.cozyNative` (`version`, `platform`, `capabilities`, `haptic(style)`)
/// - `navigator.bluetooth` implementing the exact Web Bluetooth contract required by Colorful's `Gr4Session`:
///   1. `navigator.bluetooth.requestDevice({ filters, optionalServices, acceptAllDevices })`
///   2. `device.gatt.connect()` / `device.gatt.disconnect()` / `device.gatt.connected`
///   3. `device.addEventListener('gattserverdisconnected', fn)` / `removeEventListener`
///   4. `device.gatt.getPrimaryService(uuid)`
///   5. `service.getCharacteristic(uuid)`
///   6. `characteristic.readValue()` -> `Promise<DataView>`
///   7. `characteristic.writeValueWithResponse(value)` & `characteristic.writeValue(value)`
enum BlePolyfillScript {
    static let bleHandlerName = "cozyBle"
    static let nativeHandlerName = "cozyNative"

    static func makeUserScript() -> WKUserScript {
        WKUserScript(
            source: source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
    }

    static let source: String = #"""
    (function () {
      'use strict';

      if (window.__cozyBleInstalled) return;

      const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
      function isAllowedOrigin() {
        try {
          const protocol = (window.location.protocol || '').toLowerCase();
          const host = (window.location.hostname || '').toLowerCase();
          if (!host) return false;
          if (ALLOWED_LOCAL_HOSTS.has(host)) {
            return protocol === 'http:' || protocol === 'https:';
          }
          if (protocol !== 'https:') return false;
          return host === 'cozycommons.dev' || host.endsWith('.cozycommons.dev');
        } catch (_) {
          return false;
        }
      }

      if (!isAllowedOrigin()) return;
      window.__cozyBleInstalled = true;

      function postNative(handlerName, payload) {
        const handlers = window.webkit && window.webkit.messageHandlers;
        const handler = handlers && handlers[handlerName];
        if (!handler || typeof handler.postMessage !== 'function') {
          throw new Error('Native message handler unavailable: ' + handlerName);
        }
        handler.postMessage(payload);
      }

      // Expose window.cozyNative
      try {
        if (!window.cozyNative) {
          Object.defineProperty(window, 'cozyNative', {
            value: Object.freeze({
              version: 1,
              platform: 'ios',
              capabilities: Object.freeze(['bluetooth', 'haptics']),
              haptic: function (style) {
                try {
                  postNative('cozyNative', {
                    action: 'haptic',
                    style: String(style || 'light'),
                  });
                } catch (_) {}
              },
            }),
            configurable: false,
            enumerable: true,
            writable: false,
          });
        }
      } catch (_) {}

      // Helpers
      function makeBleError(name, message) {
        const errName = name || 'NetworkError';
        const errMsg = message || 'Bluetooth operation failed.';
        try {
          return new DOMException(errMsg, errName);
        } catch (_) {
          const err = new Error(errMsg);
          err.name = errName;
          return err;
        }
      }

      function normalizeUuid(uuid) {
        if (typeof uuid === 'number') {
          const hex = (uuid >>> 0).toString(16).padStart(4, '0');
          return normalizeUuid(hex);
        }
        const raw = String(uuid || '').trim().toLowerCase().replace(/^0x/, '');
        if (/^[0-9a-f]{4}$/.test(raw)) {
          return '0000' + raw + '-0000-1000-8000-00805f9b34fb';
        }
        if (/^[0-9a-f]{8}$/.test(raw)) {
          return raw + '-0000-1000-8000-00805f9b34fb';
        }
        return raw;
      }

      function bytesToBase64(bufferSource) {
        let bytes;
        if (bufferSource instanceof ArrayBuffer) {
          bytes = new Uint8Array(bufferSource);
        } else if (ArrayBuffer.isView(bufferSource)) {
          bytes = new Uint8Array(bufferSource.buffer, bufferSource.byteOffset, bufferSource.byteLength);
        } else {
          throw makeBleError('TypeError', 'Expected BufferSource (Uint8Array, ArrayBuffer, or DataView).');
        }
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          const slice = bytes.subarray(i, i + chunkSize);
          binary += String.fromCharCode.apply(null, slice);
        }
        return window.btoa(binary);
      }

      function base64ToDataView(base64) {
        const binary = window.atob(base64 || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }

      // Request / response multiplexer
      let nextRequestId = 1;
      const pending = new Map();
      const devicesById = new Map();

      function sendBleRequest(action, params) {
        return new Promise(function (resolve, reject) {
          const id = nextRequestId++;
          pending.set(id, { resolve: resolve, reject: reject });
          try {
            postNative('cozyBle', Object.assign({ id: id, action: action }, params || {}));
          } catch (error) {
            pending.delete(id);
            reject(makeBleError('NotSupportedError', error && error.message ? error.message : String(error)));
          }
        });
      }

      function createCharacteristic(device, service, uuid) {
        const characteristic = {
          uuid: uuid,
          service: service,
          value: null,
          readValue: function () {
            if (!device._connected) {
              return Promise.reject(makeBleError('NetworkError', 'GATT Server is disconnected. Cannot perform GATT operations.'));
            }
            return sendBleRequest('readValue', {
              deviceId: device.id,
              serviceUuid: service.uuid,
              characteristicUuid: uuid,
            }).then(function (res) {
              const view = base64ToDataView(res && res.base64 ? res.base64 : '');
              characteristic.value = view;
              return view;
            });
          },
          writeValueWithResponse: function (value) {
            if (!device._connected) {
              return Promise.reject(makeBleError('NetworkError', 'GATT Server is disconnected. Cannot perform GATT operations.'));
            }
            let base64;
            try {
              base64 = bytesToBase64(value);
            } catch (err) {
              return Promise.reject(err);
            }
            return sendBleRequest('writeValue', {
              deviceId: device.id,
              serviceUuid: service.uuid,
              characteristicUuid: uuid,
              base64: base64,
              withResponse: true,
            }).then(function () { return undefined; });
          },
          writeValueWithoutResponse: function (value) {
            if (!device._connected) {
              return Promise.reject(makeBleError('NetworkError', 'GATT Server is disconnected. Cannot perform GATT operations.'));
            }
            let base64;
            try {
              base64 = bytesToBase64(value);
            } catch (err) {
              return Promise.reject(err);
            }
            return sendBleRequest('writeValue', {
              deviceId: device.id,
              serviceUuid: service.uuid,
              characteristicUuid: uuid,
              base64: base64,
              withResponse: false,
            }).then(function () { return undefined; });
          },
          writeValue: function (value) {
            return characteristic.writeValueWithResponse(value);
          },
        };
        return characteristic;
      }

      function createService(device, uuid) {
        const service = {
          uuid: uuid,
          device: device,
          isPrimary: true,
          getCharacteristic: function (characteristicUuid) {
            if (!device._connected) {
              return Promise.reject(makeBleError('NetworkError', 'GATT Server is disconnected. Cannot retrieve characteristics.'));
            }
            const normalized = normalizeUuid(characteristicUuid);
            return sendBleRequest('getCharacteristic', {
              deviceId: device.id,
              serviceUuid: uuid,
              characteristicUuid: normalized,
            }).then(function (res) {
              return createCharacteristic(device, service, (res && res.uuid) || normalized);
            });
          },
        };
        return service;
      }

      function getOrCreateDevice(info) {
        const id = String(info.id);
        let device = devicesById.get(id);
        if (device) {
          if (info.name) device._name = info.name;
          return device;
        }

        const listeners = new Map();

        function dispatchDeviceEvent(type) {
          const set = listeners.get(type);
          if (!set || set.size === 0) return;
          const event = typeof Event === 'function' ? new Event(type) : { type: type, target: device };
          Array.from(set).forEach(function (fn) {
            try {
              if (typeof fn === 'function') {
                fn.call(device, event);
              } else if (fn && typeof fn.handleEvent === 'function') {
                fn.handleEvent(event);
              }
            } catch (_) {}
          });
        }

        device = {
          id: id,
          _name: info.name || undefined,
          _connected: false,
          _connectEpoch: 0,
          _activeConnectEpoch: 0,
          get name() {
            return device._name;
          },
          addEventListener: function (type, listener) {
            if (!type || !listener) return;
            let set = listeners.get(type);
            if (!set) {
              set = new Set();
              listeners.set(type, set);
            }
            set.add(listener);
          },
          removeEventListener: function (type, listener) {
            const set = listeners.get(type);
            if (set) set.delete(listener);
          },
          _notifyDisconnected: function () {
            device._connectEpoch += 1;
            device._activeConnectEpoch = 0;
            if (!device._connected) return;
            device._connected = false;
            dispatchDeviceEvent('gattserverdisconnected');
          },
        };

        const gatt = {
          device: device,
          get connected() {
            return device._connected;
          },
          connect: function () {
            if (device._connected) {
              return Promise.resolve(gatt);
            }
            const epoch = ++device._connectEpoch;
            device._activeConnectEpoch = epoch;
            return sendBleRequest('connect', { deviceId: id }).then(function () {
              if (device._connectEpoch !== epoch) {
                if (device._activeConnectEpoch === 0) {
                  device._connected = false;
                  try {
                    postNative('cozyBle', {
                      id: 0,
                      action: 'disconnect',
                      deviceId: id,
                    });
                  } catch (_) {}
                }
                throw makeBleError('AbortError', 'Connection was cancelled by disconnect.');
              }
              device._activeConnectEpoch = 0;
              device._connected = true;
              return gatt;
            }, function (err) {
              if (device._connectEpoch === epoch) {
                device._activeConnectEpoch = 0;
                device._connected = false;
              }
              throw err;
            });
          },
          disconnect: function () {
            const wasConnected = device._connected;
            device._connectEpoch += 1;
            device._activeConnectEpoch = 0;
            device._connected = false;
            try {
              postNative('cozyBle', {
                id: 0,
                action: 'disconnect',
                deviceId: id,
              });
            } catch (_) {}
            if (wasConnected) {
              dispatchDeviceEvent('gattserverdisconnected');
            }
          },
          getPrimaryService: function (serviceUuid) {
            if (!device._connected) {
              return Promise.reject(makeBleError('NetworkError', 'GATT Server is disconnected. Cannot retrieve services.'));
            }
            const normalized = normalizeUuid(serviceUuid);
            return sendBleRequest('getPrimaryService', {
              deviceId: id,
              serviceUuid: normalized,
            }).then(function (res) {
              return createService(device, (res && res.uuid) || normalized);
            });
          },
        };

        device.gatt = gatt;
        devicesById.set(id, device);
        return device;
      }

      // Native -> JS callback receiver
      Object.defineProperty(window, '__cozyBleBridge', {
        value: Object.freeze({
          onResponse: function (payload) {
            if (!payload || typeof payload.id !== 'number') return;
            const entry = pending.get(payload.id);
            if (!entry) return;
            pending.delete(payload.id);
            if (payload.ok) {
              entry.resolve(payload.result);
            } else {
              const err = payload.error || {};
              entry.reject(makeBleError(err.name, err.message));
            }
          },
          onEvent: function (payload) {
            if (!payload || !payload.type) return;
            if (payload.type === 'gattserverdisconnected' && payload.deviceId) {
              const device = devicesById.get(String(payload.deviceId));
              if (device) {
                device._notifyDisconnected();
              }
            }
          },
        }),
        configurable: false,
        enumerable: false,
        writable: false,
      });

      // Install navigator.bluetooth
      if (!navigator.bluetooth) {
        const bluetoothApi = Object.freeze({
          getAvailability: function () {
            return sendBleRequest('getAvailability', {}).then(function (res) {
              return Boolean(res && res.available);
            });
          },
          requestDevice: function (options) {
            const opts = options || {};
            const acceptAllDevices = Boolean(opts.acceptAllDevices);
            const rawFilters = Array.isArray(opts.filters) ? opts.filters : [];
            if (!acceptAllDevices && rawFilters.length === 0) {
              return Promise.reject(
                makeBleError('TypeError', "Failed to execute 'requestDevice' on 'Bluetooth': Either 'filters' should be present or 'acceptAllDevices' should be true.")
              );
            }
            const filters = rawFilters.map(function (f) {
              const out = {};
              if (typeof f.name === 'string') out.name = f.name;
              if (typeof f.namePrefix === 'string') out.namePrefix = f.namePrefix;
              if (Array.isArray(f.services)) {
                out.services = f.services.map(normalizeUuid);
              }
              return out;
            });
            const optionalServices = Array.isArray(opts.optionalServices)
              ? opts.optionalServices.map(normalizeUuid)
              : [];

            return sendBleRequest('requestDevice', {
              acceptAllDevices: acceptAllDevices,
              filters: filters,
              optionalServices: optionalServices,
            }).then(function (deviceInfo) {
              return getOrCreateDevice(deviceInfo);
            });
          },
        });

        try {
          Object.defineProperty(navigator, 'bluetooth', {
            value: bluetoothApi,
            configurable: true,
            enumerable: true,
            writable: false,
          });
        } catch (_) {
          try {
            Object.defineProperty(Navigator.prototype, 'bluetooth', {
              get: function () { return bluetoothApi; },
              configurable: true,
              enumerable: true,
            });
          } catch (_) {}
        }
      }
    })();
    """#
}
