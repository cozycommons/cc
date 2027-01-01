import CoreBluetooth
import Foundation
import WebKit

/// Web Bluetooth device filter matching spec semantics (AND within a filter, OR across filters).
struct BleDeviceFilter: Equatable {
    let services: [String]
    let name: String?
    let namePrefix: String?

    init(services: [String] = [], name: String? = nil, namePrefix: String? = nil) {
        self.services = services.compactMap { BleUUID.normalize($0) }
        self.name = name
        self.namePrefix = namePrefix
    }

    init?(dictionary: [String: Any]) {
        let rawServices = dictionary["services"] as? [String] ?? []
        let normalizedServices = rawServices.compactMap { BleUUID.normalize($0) }
        let name = dictionary["name"] as? String
        let namePrefix = dictionary["namePrefix"] as? String

        guard !normalizedServices.isEmpty || name != nil || namePrefix != nil else {
            return nil
        }
        self.services = normalizedServices
        self.name = name
        self.namePrefix = namePrefix
    }

    func matches(deviceName: String?, advertisedServiceUUIDs: [String]) -> Bool {
        if let expectedName = name {
            guard deviceName == expectedName else { return false }
        }
        if let prefix = namePrefix {
            guard let actualName = deviceName, actualName.hasPrefix(prefix) else { return false }
        }
        if !services.isEmpty {
            let normalizedAdvertised = Set(advertisedServiceUUIDs.compactMap { BleUUID.normalize($0) })
            for required in services where !normalizedAdvertised.contains(required) {
                return false
            }
        }
        return true
    }
}

struct BleDiscoveredDevice: Identifiable, Equatable {
    let id: String
    let name: String
    let rssi: Int
    let isSimulated: Bool
    let advertisedServiceUUIDs: [String]
}

struct BleLogEntry: Identifiable, Equatable {
    let id = UUID()
    let timestamp: Date
    let message: String
}

/// FIFO serialization queue for CoreBluetooth service / characteristic discovery requests.
/// Ensures only one `discoverServices` or `discoverCharacteristics` call is in-flight per key at a time.
struct BleDiscoveryQueue<Key: Hashable, Request> {
    private var queues: [Key: [Request]] = [:]

    /// Enqueues `request` for `key`. Returns `true` if it is now the active head and should start immediately.
    @discardableResult
    mutating func enqueue(_ request: Request, for key: Key) -> Bool {
        queues[key, default: []].append(request)
        return queues[key]?.count == 1
    }

    /// Returns the active head without removing it.
    func head(for key: Key) -> Request? {
        queues[key]?.first
    }

    /// Pops and returns the active head for `key`, along with the next waiting head (if any).
    mutating func completeHead(for key: Key) -> (completed: Request, next: Request?)? {
        guard var list = queues[key], !list.isEmpty else { return nil }
        let completed = list.removeFirst()
        if list.isEmpty {
            queues.removeValue(forKey: key)
            return (completed, nil)
        } else {
            queues[key] = list
            return (completed, list.first)
        }
    }

    /// Drains and returns all queued requests (active head + waiting tail) whose key matches `predicate`.
    mutating func drainAll(where predicate: (Key) -> Bool) -> [Request] {
        var drained: [Request] = []
        for key in Array(queues.keys) where predicate(key) {
            if let list = queues.removeValue(forKey: key) {
                drained.append(contentsOf: list)
            }
        }
        return drained
    }

    var isEmpty: Bool { queues.isEmpty }

    func count(for key: Key) -> Int {
        queues[key]?.count ?? 0
    }
}

/// Native `CoreBluetooth` <-> `navigator.bluetooth` bridge for `WKWebView`.
@MainActor
final class BluetoothBridge: NSObject, ObservableObject {
    @Published private(set) var centralState: CBManagerState = .unknown
    @Published var isSimulatedGr4Enabled: Bool {
        didSet {
            if oldValue != isSimulatedGr4Enabled {
                appendLog(isSimulatedGr4Enabled ? "Simulated Ricoh GR IV enabled." : "Simulated Ricoh GR IV disabled.")
                refreshSimulatedPickerEntry()
                if !isSimulatedGr4Enabled, connectedDevice?.isSimulated == true {
                    disconnectActiveDeviceFromNativeUI()
                }
            }
        }
    }

    @Published var isPickerPresented: Bool = false
    @Published private(set) var isScanning: Bool = false
    @Published private(set) var discoveredDevices: [BleDiscoveredDevice] = []
    @Published private(set) var connectedDevice: BleDiscoveredDevice?
    @Published private(set) var activityLog: [BleLogEntry] = []
    @Published private(set) var simulatedRevision: Int = 0

    let simulatedGr4 = SimulatedGr4Peripheral()

    weak var webView: WKWebView?

    /// Optional hooks used by unit tests to observe bridge responses/events without a live WebView.
    var onBridgeResponseForTesting: (([String: Any]) -> Void)?
    var onBridgeEventForTesting: (([String: Any]) -> Void)?

    private var centralManager: CBCentralManager?
    private var knownPeripherals: [String: CBPeripheral] = [:]
    private var activeRealConnectedIds: Set<String> = []

    struct PendingRequest {
        let id: Int
        let frame: WKFrameInfo?
    }

    struct PendingDiscovery {
        let uuid: String
        let pending: PendingRequest
    }

    private struct ActiveScanRequest {
        let pending: PendingRequest
        let filters: [BleDeviceFilter]
        let acceptAllDevices: Bool
    }

    private var activeScan: ActiveScanRequest?
    private var stateWaiters: [CheckedContinuation<CBManagerState, Never>] = []
    private var pendingConnects: [String: [PendingRequest]] = [:]
    private var serviceDiscoveryQueue = BleDiscoveryQueue<String, PendingDiscovery>()
    private var characteristicDiscoveryQueue = BleDiscoveryQueue<String, PendingDiscovery>()
    private var pendingReads: [String: [PendingRequest]] = [:]
    private var pendingWrites: [String: [PendingRequest]] = [:]
    private var jsInitiatedDisconnects: Set<String> = []

    init(enableSimulatedGr4: Bool = false) {
        self.isSimulatedGr4Enabled = enableSimulatedGr4
        super.init()
        #if targetEnvironment(simulator)
        self.centralState = .unsupported
        #endif
        if enableSimulatedGr4 {
            appendLog("Simulated Ricoh GR IV enabled via launch argument.")
        }
    }

    var bluetoothStatusLabel: String {
        if let connected = connectedDevice {
            return connected.name
        }
        if isSimulatedGr4Enabled {
            return "Sim GR IV"
        }
        switch centralState {
        case .poweredOn:
            return "BLE Ready"
        case .poweredOff:
            return "BLE Off"
        case .unauthorized:
            return "BLE Denied"
        case .unsupported:
            return "No BLE HW"
        case .resetting, .unknown:
            return "BLE"
        @unknown default:
            return "BLE"
        }
    }

    var isBluetoothHardwareUnsupported: Bool {
        #if targetEnvironment(simulator)
        return true
        #else
        return centralState == .unsupported
        #endif
    }

    var authorizationSummary: String {
        switch CBCentralManager.authorization {
        case .allowedAlways: return "Allowed"
        case .denied: return "Denied in Settings"
        case .restricted: return "Restricted"
        case .notDetermined: return "Not Yet Requested"
        @unknown default: return "Unknown"
        }
    }

    var centralStateDescription: String {
        switch centralState {
        case .poweredOn: return "Powered On"
        case .poweredOff: return "Bluetooth Powered Off"
        case .unauthorized: return "Permission Denied"
        case .unsupported: return "Unavailable on Simulator / Device"
        case .resetting: return "Resetting…"
        case .unknown: return centralManager == nil ? "Idle (initializes on scan)" : "Initializing…"
        @unknown default: return "Unknown"
        }
    }

    // MARK: - Public UI Actions

    func selectDevice(_ device: BleDiscoveredDevice) {
        guard let scan = activeScan else { return }
        stopScanning()
        activeScan = nil
        isPickerPresented = false
        appendLog("Selected \(device.name)\(device.isSimulated ? " (Simulated)" : "").")
        resolveRequest(scan.pending, result: [
            "id": device.id,
            "name": device.name,
        ])
    }

    func cancelDevicePicker() {
        stopScanning()
        isPickerPresented = false
        if let scan = activeScan {
            activeScan = nil
            appendLog("User cancelled Bluetooth device chooser.")
            rejectRequest(
                scan.pending,
                name: "NotFoundError",
                message: "User cancelled the requestDevice() chooser."
            )
        }
    }

    func disconnectActiveDeviceFromNativeUI() {
        guard let active = connectedDevice else { return }
        appendLog("Disconnected \(active.name) from native BLE panel.")
        if active.isSimulated {
            simulatedGr4.disconnect()
            connectedDevice = nil
            sendDisconnectedEvent(deviceId: active.id)
        } else if let peripheral = knownPeripherals[active.id], let central = centralManager {
            central.cancelPeripheralConnection(peripheral)
        } else {
            connectedDevice = nil
            sendDisconnectedEvent(deviceId: active.id)
        }
    }

    func resetSimulatedCamera() {
        simulatedGr4.reset()
        simulatedRevision += 1
        appendLog("Reset Simulated GR IV Custom 1–3 slots to factory defaults.")
    }

    func handlePageNavigationReset() {
        if activeScan != nil {
            cancelDevicePicker()
        }
    }

    // MARK: - WKScriptMessage Entry Point

    func handleScriptMessage(_ message: WKScriptMessage) {
        let frame = message.frameInfo
        let body = message.body as? [String: Any] ?? [:]
        let requestId = body["id"] as? Int ?? 0
        let pending = PendingRequest(id: requestId, frame: frame)

        guard BleOriginPolicy.isAllowed(securityOrigin: frame.securityOrigin) else {
            let origin = "\(frame.securityOrigin.protocol)://\(frame.securityOrigin.host)"
            appendLog("Blocked BLE request from disallowed origin: \(origin)")
            if requestId > 0 {
                rejectRequest(
                    pending,
                    name: "SecurityError",
                    message: "Origin \(origin) is not permitted to access native Bluetooth."
                )
            }
            return
        }

        guard let action = body["action"] as? String else {
            if requestId > 0 {
                rejectRequest(pending, name: "TypeError", message: "Missing Bluetooth bridge action.")
            }
            return
        }

        switch action {
        case "getAvailability":
            let available = isSimulatedGr4Enabled || centralState == .poweredOn || !isBluetoothHardwareUnsupported
            resolveRequest(pending, result: ["available": available])

        case "requestDevice":
            handleRequestDevice(pending: pending, body: body)

        case "connect":
            guard let deviceId = body["deviceId"] as? String else {
                rejectRequest(pending, name: "TypeError", message: "Missing deviceId.")
                return
            }
            handleConnect(pending: pending, deviceId: deviceId)

        case "disconnect":
            if let deviceId = body["deviceId"] as? String {
                handleJsDisconnect(deviceId: deviceId)
            }

        case "getPrimaryService":
            guard let deviceId = body["deviceId"] as? String,
                  let rawService = body["serviceUuid"] as? String,
                  let serviceUuid = BleUUID.normalize(rawService) else {
                rejectRequest(pending, name: "TypeError", message: "Invalid deviceId or serviceUuid.")
                return
            }
            handleGetPrimaryService(pending: pending, deviceId: deviceId, serviceUuid: serviceUuid)

        case "getCharacteristic":
            guard let deviceId = body["deviceId"] as? String,
                  let rawService = body["serviceUuid"] as? String,
                  let rawChar = body["characteristicUuid"] as? String,
                  let serviceUuid = BleUUID.normalize(rawService),
                  let charUuid = BleUUID.normalize(rawChar) else {
                rejectRequest(pending, name: "TypeError", message: "Invalid GATT characteristic arguments.")
                return
            }
            handleGetCharacteristic(
                pending: pending,
                deviceId: deviceId,
                serviceUuid: serviceUuid,
                characteristicUuid: charUuid
            )

        case "readValue":
            guard let deviceId = body["deviceId"] as? String,
                  let rawService = body["serviceUuid"] as? String,
                  let rawChar = body["characteristicUuid"] as? String,
                  let serviceUuid = BleUUID.normalize(rawService),
                  let charUuid = BleUUID.normalize(rawChar) else {
                rejectRequest(pending, name: "TypeError", message: "Invalid readValue arguments.")
                return
            }
            handleReadValue(
                pending: pending,
                deviceId: deviceId,
                serviceUuid: serviceUuid,
                characteristicUuid: charUuid
            )

        case "writeValue":
            guard let deviceId = body["deviceId"] as? String,
                  let rawService = body["serviceUuid"] as? String,
                  let rawChar = body["characteristicUuid"] as? String,
                  let serviceUuid = BleUUID.normalize(rawService),
                  let charUuid = BleUUID.normalize(rawChar),
                  let base64 = body["base64"] as? String,
                  let data = Data(base64Encoded: base64) else {
                rejectRequest(pending, name: "TypeError", message: "Invalid writeValue arguments.")
                return
            }
            let withResponse = body["withResponse"] as? Bool ?? true
            handleWriteValue(
                pending: pending,
                deviceId: deviceId,
                serviceUuid: serviceUuid,
                characteristicUuid: charUuid,
                data: data,
                withResponse: withResponse
            )

        default:
            if requestId > 0 {
                rejectRequest(pending, name: "NotSupportedError", message: "Unsupported BLE action: \(action)")
            }
        }
    }

    // MARK: - BLE Operations

    private func handleRequestDevice(pending: PendingRequest, body: [String: Any]) {
        // Cancel any previous open scan cleanly.
        if activeScan != nil {
            cancelDevicePicker()
        }

        let acceptAll = body["acceptAllDevices"] as? Bool ?? false
        let rawFilters = body["filters"] as? [[String: Any]] ?? []
        let filters = rawFilters.compactMap { BleDeviceFilter(dictionary: $0) }

        if !acceptAll && filters.isEmpty {
            rejectRequest(pending, name: "TypeError", message: "requestDevice requires filters or acceptAllDevices.")
            return
        }

        activeScan = ActiveScanRequest(pending: pending, filters: filters, acceptAllDevices: acceptAll)
        discoveredDevices = []

        Task { @MainActor in
            let state = await ensureCentralStateReady()
            guard let scan = activeScan, scan.pending.id == pending.id else { return }

            if !isSimulatedGr4Enabled {
                switch state {
                case .poweredOff:
                    activeScan = nil
                    appendLog("Bluetooth is powered off.")
                    rejectRequest(
                        pending,
                        name: "NotFoundError",
                        message: "Bluetooth is turned off. Turn on Bluetooth in iOS Settings and try again."
                    )
                    return
                case .unauthorized:
                    activeScan = nil
                    appendLog("Bluetooth permission denied.")
                    rejectRequest(
                        pending,
                        name: "NotAllowedError",
                        message: "Bluetooth permission is denied. Enable Bluetooth for Cozy Commons in iOS Settings."
                    )
                    return
                case .unknown, .resetting:
                    activeScan = nil
                    appendLog("Bluetooth adapter did not become ready in time.")
                    rejectRequest(
                        pending,
                        name: "NetworkError",
                        message: "Bluetooth adapter is resetting or unavailable. Please try again."
                    )
                    return
                case .unsupported:
                    #if !targetEnvironment(simulator)
                    activeScan = nil
                    appendLog("Bluetooth LE is unsupported on this device.")
                    rejectRequest(
                        pending,
                        name: "NotSupportedError",
                        message: "Bluetooth LE is unsupported on this device."
                    )
                    return
                    #else
                    break
                    #endif
                case .poweredOn:
                    break
                @unknown default:
                    activeScan = nil
                    rejectRequest(pending, name: "NetworkError", message: "Bluetooth adapter state is unknown.")
                    return
                }
            }

            refreshSimulatedPickerEntry()
            isPickerPresented = true

            if state == .poweredOn, let central = centralManager {
                isScanning = true
                appendLog("Scanning for Bluetooth LE devices…")
                central.scanForPeripherals(
                    withServices: nil,
                    options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
                )
            } else if isSimulatedGr4Enabled {
                isScanning = false
                appendLog("Showing Simulated Ricoh GR IV in chooser.")
            } else if state == .unsupported {
                isScanning = false
                appendLog("CoreBluetooth unsupported on Simulator — chooser offers Simulated GR IV toggle.")
            }
        }
    }

    private func handleConnect(pending: PendingRequest, deviceId: String) {
        if deviceId == simulatedGr4.id {
            guard isSimulatedGr4Enabled else {
                rejectRequest(pending, name: "NetworkError", message: "Simulated Ricoh GR IV is disabled.")
                return
            }
            simulatedGr4.connect()
            connectedDevice = BleDiscoveredDevice(
                id: simulatedGr4.id,
                name: simulatedGr4.name,
                rssi: -42,
                isSimulated: true,
                advertisedServiceUUIDs: simulatedGr4.advertisedServices
            )
            simulatedRevision += 1
            appendLog("Connected to \(simulatedGr4.name) (Simulated).")
            resolveRequest(pending, result: ["connected": true])
            return
        }

        guard let central = ensureCentralManager(), central.state == .poweredOn else {
            rejectRequest(pending, name: "NetworkError", message: "Bluetooth adapter is not powered on.")
            return
        }

        guard let peripheral = resolvePeripheral(deviceId: deviceId, central: central) else {
            rejectRequest(pending, name: "NotFoundError", message: "Bluetooth device \(deviceId) is no longer available.")
            return
        }

        if peripheral.state == .connected {
            activeRealConnectedIds.insert(deviceId)
            connectedDevice = BleDiscoveredDevice(
                id: deviceId,
                name: peripheral.name ?? "Bluetooth Device",
                rssi: -50,
                isSimulated: false,
                advertisedServiceUUIDs: []
            )
            resolveRequest(pending, result: ["connected": true])
            return
        }

        peripheral.delegate = self
        pendingConnects[deviceId, default: []].append(pending)
        appendLog("Connecting to \(peripheral.name ?? deviceId)…")
        central.connect(peripheral, options: nil)

        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard let self else { return }
            guard let waiting = self.pendingConnects[deviceId],
                  let idx = waiting.firstIndex(where: { $0.id == pending.id }) else {
                return
            }
            self.pendingConnects[deviceId]?.remove(at: idx)
            if self.pendingConnects[deviceId]?.isEmpty == true {
                self.pendingConnects.removeValue(forKey: deviceId)
            }
            central.cancelPeripheralConnection(peripheral)
            self.rejectRequest(pending, name: "NetworkError", message: "Timed out connecting to Bluetooth device.")
        }
    }

    private func handleJsDisconnect(deviceId: String) {
        if deviceId == simulatedGr4.id {
            simulatedGr4.disconnect()
            if connectedDevice?.id == deviceId {
                connectedDevice = nil
            }
            simulatedRevision += 1
            appendLog("Disconnected \(simulatedGr4.name).")
            return
        }

        if let peripheral = knownPeripherals[deviceId], let central = centralManager {
            jsInitiatedDisconnects.insert(deviceId)
            central.cancelPeripheralConnection(peripheral)
            appendLog("Disconnecting \(peripheral.name ?? deviceId)…")
        }
        if connectedDevice?.id == deviceId {
            connectedDevice = nil
        }
    }

    private func handleGetPrimaryService(pending: PendingRequest, deviceId: String, serviceUuid: String) {
        if deviceId == simulatedGr4.id {
            guard simulatedGr4.isConnected else {
                rejectRequest(pending, name: "NetworkError", message: "GATT Server is disconnected.")
                return
            }
            guard simulatedGr4.hasService(serviceUuid) else {
                rejectRequest(pending, name: "NotFoundError", message: "No Services matching UUID \(serviceUuid) found in Device.")
                return
            }
            resolveRequest(pending, result: ["uuid": serviceUuid])
            return
        }

        guard let peripheral = knownPeripherals[deviceId], peripheral.state == .connected else {
            rejectRequest(pending, name: "NetworkError", message: "GATT Server is disconnected.")
            return
        }

        if let existing = peripheral.services?.first(where: { BleUUID.normalize($0.uuid.uuidString) == serviceUuid }) {
            resolveRequest(pending, result: ["uuid": BleUUID.normalize(existing.uuid.uuidString) ?? serviceUuid])
            return
        }

        peripheral.delegate = self
        let shouldStart = enqueueServiceDiscovery(deviceId: deviceId, serviceUuid: serviceUuid, pending: pending)
        if shouldStart {
            peripheral.discoverServices([CBUUID(string: serviceUuid)])
        }
    }

    private func handleGetCharacteristic(
        pending: PendingRequest,
        deviceId: String,
        serviceUuid: String,
        characteristicUuid: String
    ) {
        if deviceId == simulatedGr4.id {
            guard simulatedGr4.isConnected else {
                rejectRequest(pending, name: "NetworkError", message: "GATT Server is disconnected.")
                return
            }
            guard simulatedGr4.hasService(serviceUuid) else {
                rejectRequest(pending, name: "NotFoundError", message: "Service \(serviceUuid) not found.")
                return
            }
            guard simulatedGr4.hasCharacteristic(service: serviceUuid, characteristic: characteristicUuid) else {
                rejectRequest(pending, name: "NotFoundError", message: "Characteristic \(characteristicUuid) not found.")
                return
            }
            resolveRequest(pending, result: ["uuid": characteristicUuid])
            return
        }

        guard let peripheral = knownPeripherals[deviceId], peripheral.state == .connected else {
            rejectRequest(pending, name: "NetworkError", message: "GATT Server is disconnected.")
            return
        }

        guard let service = peripheral.services?.first(where: { BleUUID.normalize($0.uuid.uuidString) == serviceUuid }) else {
            rejectRequest(pending, name: "NotFoundError", message: "Service \(serviceUuid) must be discovered first.")
            return
        }

        if let existing = service.characteristics?.first(where: { BleUUID.normalize($0.uuid.uuidString) == characteristicUuid }) {
            resolveRequest(pending, result: ["uuid": BleUUID.normalize(existing.uuid.uuidString) ?? characteristicUuid])
            return
        }

        let shouldStart = enqueueCharacteristicDiscovery(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            characteristicUuid: characteristicUuid,
            pending: pending
        )
        if shouldStart {
            peripheral.discoverCharacteristics([CBUUID(string: characteristicUuid)], for: service)
        }
    }

    private func handleReadValue(
        pending: PendingRequest,
        deviceId: String,
        serviceUuid: String,
        characteristicUuid: String
    ) {
        if deviceId == simulatedGr4.id {
            do {
                let data = try simulatedGr4.readCharacteristic(service: serviceUuid, characteristic: characteristicUuid)
                resolveRequest(pending, result: ["base64": data.base64EncodedString()])
            } catch let error as SimulatedGr4Error {
                rejectRequest(pending, name: error.domExceptionName, message: error.localizedDescription)
            } catch {
                rejectRequest(pending, name: "NetworkError", message: error.localizedDescription)
            }
            return
        }

        guard let (peripheral, characteristic) = lookupCharacteristic(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            characteristicUuid: characteristicUuid
        ) else {
            rejectRequest(pending, name: "NetworkError", message: "Characteristic unavailable or device disconnected.")
            return
        }

        let key = charKey(deviceId: deviceId, charUuid: characteristicUuid)
        pendingReads[key, default: []].append(pending)
        peripheral.readValue(for: characteristic)
    }

    private func handleWriteValue(
        pending: PendingRequest,
        deviceId: String,
        serviceUuid: String,
        characteristicUuid: String,
        data: Data,
        withResponse: Bool
    ) {
        if deviceId == simulatedGr4.id {
            do {
                try simulatedGr4.writeCharacteristic(service: serviceUuid, characteristic: characteristicUuid, data: data)
                simulatedRevision += 1
                appendLog("Wrote \(data.count)B to simulated \(characteristicUuid.prefix(8))…")
                resolveRequest(pending, result: ["written": data.count])
            } catch let error as SimulatedGr4Error {
                rejectRequest(pending, name: error.domExceptionName, message: error.localizedDescription)
            } catch {
                rejectRequest(pending, name: "NetworkError", message: error.localizedDescription)
            }
            return
        }

        guard let (peripheral, characteristic) = lookupCharacteristic(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            characteristicUuid: characteristicUuid
        ) else {
            rejectRequest(pending, name: "NetworkError", message: "Characteristic unavailable or device disconnected.")
            return
        }

        if withResponse || !characteristic.properties.contains(.writeWithoutResponse) {
            let key = charKey(deviceId: deviceId, charUuid: characteristicUuid)
            pendingWrites[key, default: []].append(pending)
            peripheral.writeValue(data, for: characteristic, type: .withResponse)
        } else {
            peripheral.writeValue(data, for: characteristic, type: .withoutResponse)
            resolveRequest(pending, result: ["written": data.count])
        }
    }

    // MARK: - Internal Helpers

    private func ensureCentralManager() -> CBCentralManager? {
        #if targetEnvironment(simulator)
        centralState = .unsupported
        return nil
        #else
        if let centralManager {
            return centralManager
        }
        let manager = CBCentralManager(
            delegate: self,
            queue: .main,
            options: [CBCentralManagerOptionShowPowerAlertKey: false]
        )
        self.centralManager = manager
        self.centralState = manager.state
        return manager
        #endif
    }

    private func ensureCentralStateReady() async -> CBManagerState {
        guard let manager = ensureCentralManager() else {
            return .unsupported
        }
        if manager.state != .unknown && manager.state != .resetting {
            centralState = manager.state
            return manager.state
        }

        return await withCheckedContinuation { continuation in
            stateWaiters.append(continuation)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard let self else { return }
                let waiters = self.stateWaiters
                self.stateWaiters.removeAll()
                let current = self.centralManager?.state ?? self.centralState
                for waiter in waiters {
                    waiter.resume(returning: current)
                }
            }
        }
    }

    private func stopScanning() {
        isScanning = false
        centralManager?.stopScan()
    }

    private func refreshSimulatedPickerEntry() {
        guard let scan = activeScan else { return }
        discoveredDevices.removeAll { $0.isSimulated }
        guard isSimulatedGr4Enabled else { return }

        let matches = scan.acceptAllDevices || scan.filters.contains {
            $0.matches(deviceName: simulatedGr4.name, advertisedServiceUUIDs: simulatedGr4.advertisedServices)
        }
        if matches {
            let simEntry = BleDiscoveredDevice(
                id: simulatedGr4.id,
                name: simulatedGr4.name,
                rssi: -42,
                isSimulated: true,
                advertisedServiceUUIDs: simulatedGr4.advertisedServices
            )
            discoveredDevices.insert(simEntry, at: 0)
        }
    }

    private func resolvePeripheral(deviceId: String, central: CBCentralManager) -> CBPeripheral? {
        if let cached = knownPeripherals[deviceId] {
            return cached
        }
        if let uuid = UUID(uuidString: deviceId),
           let retrieved = central.retrievePeripherals(withIdentifiers: [uuid]).first {
            knownPeripherals[deviceId] = retrieved
            return retrieved
        }
        return nil
    }

    private func lookupCharacteristic(
        deviceId: String,
        serviceUuid: String,
        characteristicUuid: String
    ) -> (CBPeripheral, CBCharacteristic)? {
        guard let peripheral = knownPeripherals[deviceId],
              peripheral.state == .connected,
              let service = peripheral.services?.first(where: { BleUUID.normalize($0.uuid.uuidString) == serviceUuid }),
              let characteristic = service.characteristics?.first(where: { BleUUID.normalize($0.uuid.uuidString) == characteristicUuid }) else {
            return nil
        }
        return (peripheral, characteristic)
    }

    private func serviceKey(deviceId: String, serviceUuid: String) -> String {
        "\(deviceId)|\(serviceUuid)"
    }

    private func charKey(deviceId: String, charUuid: String) -> String {
        "\(deviceId)|\(charUuid)"
    }

    // MARK: - Serialized Discovery Queue Helpers (Internal for Unit Testing)

    @discardableResult
    func enqueueServiceDiscovery(deviceId: String, serviceUuid: String, pending: PendingRequest) -> Bool {
        serviceDiscoveryQueue.enqueue(PendingDiscovery(uuid: serviceUuid, pending: pending), for: deviceId)
    }

    func completeServiceDiscoveryHead(
        deviceId: String,
        discoveredUUIDs: Set<String>,
        errorMessage: String?,
        kickoffNext: (String) -> Void
    ) {
        guard var step = serviceDiscoveryQueue.completeHead(for: deviceId) else { return }

        if let errorMessage {
            rejectRequest(step.completed.pending, name: "NetworkError", message: errorMessage)
        } else if discoveredUUIDs.contains(step.completed.uuid) {
            resolveRequest(step.completed.pending, result: ["uuid": step.completed.uuid])
        } else {
            rejectRequest(
                step.completed.pending,
                name: "NotFoundError",
                message: "No Services matching UUID \(step.completed.uuid) found in Device."
            )
        }

        while let next = step.next {
            if discoveredUUIDs.contains(next.uuid) {
                guard let popped = serviceDiscoveryQueue.completeHead(for: deviceId) else { return }
                resolveRequest(popped.completed.pending, result: ["uuid": popped.completed.uuid])
                step = popped
            } else {
                kickoffNext(next.uuid)
                return
            }
        }
    }

    @discardableResult
    func enqueueCharacteristicDiscovery(
        deviceId: String,
        serviceUuid: String,
        characteristicUuid: String,
        pending: PendingRequest
    ) -> Bool {
        let key = serviceKey(deviceId: deviceId, serviceUuid: serviceUuid)
        return characteristicDiscoveryQueue.enqueue(
            PendingDiscovery(uuid: characteristicUuid, pending: pending),
            for: key
        )
    }

    func completeCharacteristicDiscoveryHead(
        deviceId: String,
        serviceUuid: String,
        discoveredUUIDs: Set<String>,
        errorMessage: String?,
        kickoffNext: (String) -> Void
    ) {
        let key = serviceKey(deviceId: deviceId, serviceUuid: serviceUuid)
        guard var step = characteristicDiscoveryQueue.completeHead(for: key) else { return }

        if let errorMessage {
            rejectRequest(step.completed.pending, name: "NetworkError", message: errorMessage)
        } else if discoveredUUIDs.contains(step.completed.uuid) {
            resolveRequest(step.completed.pending, result: ["uuid": step.completed.uuid])
        } else {
            rejectRequest(
                step.completed.pending,
                name: "NotFoundError",
                message: "No Characteristics matching UUID \(step.completed.uuid) found in Service."
            )
        }

        while let next = step.next {
            if discoveredUUIDs.contains(next.uuid) {
                guard let popped = characteristicDiscoveryQueue.completeHead(for: key) else { return }
                resolveRequest(popped.completed.pending, result: ["uuid": popped.completed.uuid])
                step = popped
            } else {
                kickoffNext(next.uuid)
                return
            }
        }
    }

    /// Registers a synthetic real-peripheral state for deterministic adapter-reset unit tests.
    func registerRealPeripheralStateForTesting(
        deviceId: String,
        name: String,
        pendingConnectId: Int? = nil,
        pendingReadCharUuid: String? = nil,
        pendingReadId: Int? = nil,
        pendingWriteCharUuid: String? = nil,
        pendingWriteId: Int? = nil,
        pendingScanId: Int? = nil
    ) {
        activeRealConnectedIds.insert(deviceId)
        connectedDevice = BleDiscoveredDevice(
            id: deviceId,
            name: name,
            rssi: -55,
            isSimulated: false,
            advertisedServiceUUIDs: []
        )
        discoveredDevices.append(connectedDevice!)
        if let pendingConnectId {
            pendingConnects[deviceId, default: []].append(PendingRequest(id: pendingConnectId, frame: nil))
        }
        if let charUuid = pendingReadCharUuid, let pendingReadId {
            pendingReads[charKey(deviceId: deviceId, charUuid: charUuid), default: []]
                .append(PendingRequest(id: pendingReadId, frame: nil))
        }
        if let charUuid = pendingWriteCharUuid, let pendingWriteId {
            pendingWrites[charKey(deviceId: deviceId, charUuid: charUuid), default: []]
                .append(PendingRequest(id: pendingWriteId, frame: nil))
        }
        if let pendingScanId {
            activeScan = ActiveScanRequest(
                pending: PendingRequest(id: pendingScanId, frame: nil),
                filters: [],
                acceptAllDevices: true
            )
            isPickerPresented = true
            isScanning = true
        }
    }

    /// Handles CoreBluetooth central state transitions per Apple's `CBCentralManagerDelegate` contract.
    /// When transitioning to `.resetting`, `.poweredOff`, `.unauthorized`, or `.unsupported`, all cached
    /// real `CBPeripheral` / `CBService` / `CBCharacteristic` references are invalidated, pending real
    /// operations are rejected, and `gattserverdisconnected` is emitted for connected real peripherals.
    /// Simulated GR IV state is left untouched when simulator mode is enabled.
    func handleCentralStateTransition(_ state: CBManagerState) {
        centralState = state

        if state == .poweredOn {
            let waiters = stateWaiters
            stateWaiters.removeAll()
            for waiter in waiters {
                waiter.resume(returning: state)
            }
            if activeScan != nil && isPickerPresented && !isScanning, let central = centralManager {
                isScanning = true
                appendLog("Bluetooth powered on — starting scan…")
                central.scanForPeripherals(
                    withServices: nil,
                    options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]
                )
            }
            return
        }

        stopScanning()

        let (errorName, errorMessage): (String, String) = {
            switch state {
            case .poweredOff:
                return ("NetworkError", "Bluetooth adapter was turned off.")
            case .resetting:
                return ("NetworkError", "Bluetooth adapter is resetting; all peripheral connections were dropped.")
            case .unknown:
                return ("NetworkError", "Bluetooth adapter state became unknown; all peripheral connections were dropped.")
            case .unauthorized:
                return ("NotAllowedError", "Bluetooth permission is denied. Enable Bluetooth for Cozy Commons in iOS Settings.")
            case .unsupported:
                return ("NotSupportedError", "Bluetooth LE is unsupported on this device.")
            default:
                return ("NetworkError", "Bluetooth adapter became unavailable.")
            }
        }()

        // Collect every previously connected real peripheral before clearing caches.
        var disconnectedRealIds = activeRealConnectedIds
        for (id, peripheral) in knownPeripherals where peripheral.state == .connected {
            disconnectedRealIds.insert(id)
        }
        if let active = connectedDevice, !active.isSimulated {
            disconnectedRealIds.insert(active.id)
            connectedDevice = nil
        }

        activeRealConnectedIds.removeAll()
        knownPeripherals.removeAll()
        jsInitiatedDisconnects.removeAll()
        discoveredDevices.removeAll { !$0.isSimulated }

        // Reject all pending operations for real peripherals (never touching Simulated GR IV).
        let simId = simulatedGr4.id
        for deviceId in Array(pendingConnects.keys) where deviceId != simId {
            for pending in pendingConnects.removeValue(forKey: deviceId) ?? [] {
                rejectRequest(pending, name: errorName, message: errorMessage)
            }
        }
        for item in serviceDiscoveryQueue.drainAll(where: { $0 != simId }) {
            rejectRequest(item.pending, name: errorName, message: errorMessage)
        }
        let simPrefix = "\(simId)|"
        for item in characteristicDiscoveryQueue.drainAll(where: { !$0.hasPrefix(simPrefix) }) {
            rejectRequest(item.pending, name: errorName, message: errorMessage)
        }
        for key in Array(pendingReads.keys) where !key.hasPrefix(simPrefix) {
            for pending in pendingReads.removeValue(forKey: key) ?? [] {
                rejectRequest(pending, name: errorName, message: errorMessage)
            }
        }
        for key in Array(pendingWrites.keys) where !key.hasPrefix(simPrefix) {
            for pending in pendingWrites.removeValue(forKey: key) ?? [] {
                rejectRequest(pending, name: errorName, message: errorMessage)
            }
        }

        // Notify JS of every dropped real peripheral connection.
        for deviceId in disconnectedRealIds.sorted() {
            appendLog("Peripheral \(deviceId) invalidated due to Bluetooth state: \(centralStateDescription).")
            sendDisconnectedEvent(deviceId: deviceId)
        }

        // Resume any state waiters on terminal non-transient states (preserve on .resetting / .unknown).
        if state != .resetting && state != .unknown {
            let waiters = stateWaiters
            stateWaiters.removeAll()
            for waiter in waiters {
                waiter.resume(returning: state)
            }
        }

        // Reject active real-hardware picker/scan when simulated mode is not active.
        if let scan = activeScan, !isSimulatedGr4Enabled {
            let shouldRejectActiveScan: Bool
            switch state {
            case .poweredOff, .unauthorized:
                shouldRejectActiveScan = true
            case .resetting, .unknown:
                // If the picker was already open scanning real hardware, fail closed immediately.
                // If still awaiting initial state readiness before picker opens, let stateWaiters settle.
                shouldRejectActiveScan = isPickerPresented
            case .unsupported:
                #if targetEnvironment(simulator)
                shouldRejectActiveScan = false
                #else
                shouldRejectActiveScan = true
                #endif
            default:
                shouldRejectActiveScan = false
            }

            if shouldRejectActiveScan {
                activeScan = nil
                isPickerPresented = false
                rejectRequest(scan.pending, name: errorName, message: errorMessage)
            }
        }
    }

    private func failAllPending(for deviceId: String, message: String) {
        if let connects = pendingConnects.removeValue(forKey: deviceId) {
            for pending in connects {
                rejectRequest(pending, name: "NetworkError", message: message)
            }
        }
        for item in serviceDiscoveryQueue.drainAll(where: { $0 == deviceId }) {
            rejectRequest(item.pending, name: "NetworkError", message: message)
        }
        let prefix = "\(deviceId)|"
        for item in characteristicDiscoveryQueue.drainAll(where: { $0.hasPrefix(prefix) }) {
            rejectRequest(item.pending, name: "NetworkError", message: message)
        }
        for key in Array(pendingReads.keys) where key.hasPrefix(prefix) {
            for pending in pendingReads.removeValue(forKey: key) ?? [] {
                rejectRequest(pending, name: "NetworkError", message: message)
            }
        }
        for key in Array(pendingWrites.keys) where key.hasPrefix(prefix) {
            for pending in pendingWrites.removeValue(forKey: key) ?? [] {
                rejectRequest(pending, name: "NetworkError", message: message)
            }
        }
    }

    private func resolveRequest(_ pending: PendingRequest, result: [String: Any]) {
        guard pending.id > 0 else { return }
        sendBridgeResponse(
            payload: ["id": pending.id, "ok": true, "result": result],
            frame: pending.frame
        )
    }

    private func rejectRequest(_ pending: PendingRequest, name: String, message: String) {
        guard pending.id > 0 else { return }
        sendBridgeResponse(
            payload: ["id": pending.id, "ok": false, "error": ["name": name, "message": message]],
            frame: pending.frame
        )
    }

    private func sendBridgeResponse(payload: [String: Any], frame: WKFrameInfo?) {
        onBridgeResponseForTesting?(payload)
        guard let webView, let json = serializeJSON(payload) else { return }
        let js = "window.__cozyBleBridge && window.__cozyBleBridge.onResponse(\(json));"
        if let frame {
            webView.evaluateJavaScript(js, in: frame, in: .page) { _ in }
        } else {
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func sendDisconnectedEvent(deviceId: String) {
        let payload: [String: Any] = ["type": "gattserverdisconnected", "deviceId": deviceId]
        onBridgeEventForTesting?(payload)
        guard let webView,
              let json = serializeJSON(payload) else {
            return
        }
        let js = "window.__cozyBleBridge && window.__cozyBleBridge.onEvent(\(json));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func serializeJSON(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    private func appendLog(_ message: String) {
        activityLog.insert(BleLogEntry(timestamp: Date(), message: message), at: 0)
        if activityLog.count > 30 {
            activityLog.removeLast(activityLog.count - 30)
        }
    }
}

// MARK: - CBCentralManagerDelegate

extension BluetoothBridge: CBCentralManagerDelegate {
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let state = central.state
        Task { @MainActor in
            self.handleCentralStateTransition(state)
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        let deviceId = peripheral.identifier.uuidString
        let advertisedName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name
        let serviceUUIDs = ((advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? [])
            .compactMap { BleUUID.normalize($0.uuidString) }
        let rssiValue = RSSI.intValue

        Task { @MainActor in
            guard let scan = self.activeScan else { return }
            self.knownPeripherals[deviceId] = peripheral

            let matches = scan.acceptAllDevices || scan.filters.contains {
                $0.matches(deviceName: advertisedName, advertisedServiceUUIDs: serviceUUIDs)
            }
            guard matches else { return }

            let displayName = advertisedName?.isEmpty == false ? advertisedName! : "Unnamed BLE Device"
            let entry = BleDiscoveredDevice(
                id: deviceId,
                name: displayName,
                rssi: rssiValue,
                isSimulated: false,
                advertisedServiceUUIDs: serviceUUIDs
            )

            if let existingIdx = self.discoveredDevices.firstIndex(where: { $0.id == deviceId }) {
                self.discoveredDevices[existingIdx] = entry
            } else {
                self.discoveredDevices.append(entry)
            }
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        let deviceId = peripheral.identifier.uuidString
        let deviceName = peripheral.name ?? "Bluetooth Device"

        Task { @MainActor in
            self.knownPeripherals[deviceId] = peripheral
            self.activeRealConnectedIds.insert(deviceId)
            self.jsInitiatedDisconnects.remove(deviceId)
            self.connectedDevice = BleDiscoveredDevice(
                id: deviceId,
                name: deviceName,
                rssi: -50,
                isSimulated: false,
                advertisedServiceUUIDs: []
            )
            self.appendLog("Connected to \(deviceName).")
            let waiting = self.pendingConnects.removeValue(forKey: deviceId) ?? []
            for pending in waiting {
                self.resolveRequest(pending, result: ["connected": true])
            }
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didFailToConnect peripheral: CBPeripheral,
        error: Error?
    ) {
        let deviceId = peripheral.identifier.uuidString
        let message = error?.localizedDescription ?? "Failed to connect to Bluetooth peripheral."

        Task { @MainActor in
            self.appendLog("Failed to connect: \(message)")
            let waiting = self.pendingConnects.removeValue(forKey: deviceId) ?? []
            for pending in waiting {
                self.rejectRequest(pending, name: "NetworkError", message: message)
            }
        }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didDisconnectPeripheral peripheral: CBPeripheral,
        error: Error?
    ) {
        let deviceId = peripheral.identifier.uuidString
        let deviceName = peripheral.name ?? deviceId
        let reason = error?.localizedDescription

        Task { @MainActor in
            self.activeRealConnectedIds.remove(deviceId)
            let wasJsInitiated = self.jsInitiatedDisconnects.remove(deviceId) != nil
            if self.connectedDevice?.id == deviceId {
                self.connectedDevice = nil
            }
            self.failAllPending(for: deviceId, message: "GATT Server is disconnected.")
            if let reason {
                self.appendLog("\(deviceName) disconnected: \(reason)")
            } else {
                self.appendLog("\(deviceName) disconnected.")
            }
            if !wasJsInitiated {
                self.sendDisconnectedEvent(deviceId: deviceId)
            }
        }
    }
}

// MARK: - CBPeripheralDelegate

extension BluetoothBridge: CBPeripheralDelegate {
    nonisolated func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        let deviceId = peripheral.identifier.uuidString
        let discoveredUUIDs = Set((peripheral.services ?? []).compactMap { BleUUID.normalize($0.uuid.uuidString) })
        let errorMessage = error?.localizedDescription

        Task { @MainActor in
            self.completeServiceDiscoveryHead(
                deviceId: deviceId,
                discoveredUUIDs: discoveredUUIDs,
                errorMessage: errorMessage
            ) { nextUuid in
                if let livePeripheral = self.knownPeripherals[deviceId], livePeripheral.state == .connected {
                    livePeripheral.discoverServices([CBUUID(string: nextUuid)])
                } else {
                    self.failAllPending(for: deviceId, message: "GATT Server is disconnected.")
                }
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverCharacteristicsFor service: CBService,
        error: Error?
    ) {
        let deviceId = peripheral.identifier.uuidString
        let serviceUuid = BleUUID.normalize(service.uuid.uuidString) ?? service.uuid.uuidString.lowercased()
        let discoveredUUIDs = Set((service.characteristics ?? []).compactMap { BleUUID.normalize($0.uuid.uuidString) })
        let errorMessage = error?.localizedDescription

        Task { @MainActor in
            self.completeCharacteristicDiscoveryHead(
                deviceId: deviceId,
                serviceUuid: serviceUuid,
                discoveredUUIDs: discoveredUUIDs,
                errorMessage: errorMessage
            ) { nextUuid in
                if let livePeripheral = self.knownPeripherals[deviceId],
                   livePeripheral.state == .connected,
                   let liveService = livePeripheral.services?.first(where: { BleUUID.normalize($0.uuid.uuidString) == serviceUuid }) {
                    livePeripheral.discoverCharacteristics([CBUUID(string: nextUuid)], for: liveService)
                } else {
                    self.failAllPending(for: deviceId, message: "GATT Server is disconnected.")
                }
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let deviceId = peripheral.identifier.uuidString
        let charUuid = BleUUID.normalize(characteristic.uuid.uuidString) ?? characteristic.uuid.uuidString.lowercased()
        let data = characteristic.value ?? Data()
        let errorMessage = error?.localizedDescription

        Task { @MainActor in
            let key = self.charKey(deviceId: deviceId, charUuid: charUuid)
            guard var queue = self.pendingReads[key], !queue.isEmpty else { return }
            let pending = queue.removeFirst()
            if queue.isEmpty {
                self.pendingReads.removeValue(forKey: key)
            } else {
                self.pendingReads[key] = queue
            }

            if let errorMessage {
                self.rejectRequest(pending, name: "NetworkError", message: errorMessage)
            } else {
                self.resolveRequest(pending, result: ["base64": data.base64EncodedString()])
            }
        }
    }

    nonisolated func peripheral(
        _ peripheral: CBPeripheral,
        didWriteValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let deviceId = peripheral.identifier.uuidString
        let charUuid = BleUUID.normalize(characteristic.uuid.uuidString) ?? characteristic.uuid.uuidString.lowercased()
        let errorMessage = error?.localizedDescription

        Task { @MainActor in
            let key = self.charKey(deviceId: deviceId, charUuid: charUuid)
            guard var queue = self.pendingWrites[key], !queue.isEmpty else { return }
            let pending = queue.removeFirst()
            if queue.isEmpty {
                self.pendingWrites.removeValue(forKey: key)
            } else {
                self.pendingWrites[key] = queue
            }

            if let errorMessage {
                self.rejectRequest(pending, name: "NetworkError", message: errorMessage)
            } else {
                self.resolveRequest(pending, result: ["ok": true])
            }
        }
    }
}
