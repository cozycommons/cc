import AuthenticationServices
import Combine
import Network
import WebKit
import XCTest
@testable import CozyCommons

private final class TestScriptHandler: NSObject, WKScriptMessageHandler {
    let onMessage: (WKScriptMessage) -> Void

    init(_ onMessage: @escaping (WKScriptMessage) -> Void) {
        self.onMessage = onMessage
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        onMessage(message)
    }
}

private final class TestNavigationWaiter: NSObject, WKNavigationDelegate {
    var continuation: CheckedContinuation<Void, Never>?

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        continuation?.resume()
        continuation = nil
    }
}

final class CozyCommonsTests: XCTestCase {

    // MARK: - BleOriginPolicy

    func testBleOriginPolicyAllowsCozyCommonsAndLocalDevOrigins() {
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "cozycommons.dev", protocol: "https"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "colorful.cozycommons.dev", protocol: "https"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "COLORFUL.COZYCOMMONS.DEV", protocol: "HTTPS:"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "preview.colorful.cozycommons.dev", protocol: "https"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "127.0.0.1", protocol: "http"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "127.0.0.1", protocol: "https"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "localhost", protocol: "http"))
        XCTAssertTrue(BleOriginPolicy.isAllowed(host: "localhost", protocol: "https"))
    }

    func testBleOriginPolicyRejectsDisallowedAndSpoofedOrigins() {
        // Plain HTTP is forbidden for cozycommons.dev
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "cozycommons.dev", protocol: "http"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "colorful.cozycommons.dev", protocol: "http"))

        // Spoofed suffix / lookalike domains
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "evilcozycommons.dev", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "cozycommons.dev.evil.com", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "example.com", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: ".cozycommons.dev", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "-bad.cozycommons.dev", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "cozycommons.dev@evil.com", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "", protocol: "https"))
        XCTAssertFalse(BleOriginPolicy.isAllowed(host: "localhost", protocol: "file"))
    }

    // MARK: - UUID Normalization

    func testBleUuidNormalization() {
        XCTAssertEqual(
            BleUUID.normalize("180f"),
            "0000180f-0000-1000-8000-00805f9b34fb"
        )
        XCTAssertEqual(
            BleUUID.normalize("0x180A"),
            "0000180a-0000-1000-8000-00805f9b34fb"
        )
        XCTAssertEqual(
            BleUUID.normalize("0000180F"),
            "0000180f-0000-1000-8000-00805f9b34fb"
        )
        XCTAssertEqual(
            BleUUID.normalize("9F00F387-8345-4BBC-8B92-B87B52E3091A"),
            Gr4GattUUIDs.shootingService
        )
        XCTAssertEqual(
            BleUUID.normalize("  0F291746-0C80-4726-87A7-3C501FD3B4B6  "),
            Gr4GattUUIDs.controlService
        )

        XCTAssertNil(BleUUID.normalize(""))
        XCTAssertNil(BleUUID.normalize("not-a-uuid"))
        XCTAssertNil(BleUUID.normalize("9f00f387-8345-4bbc-8b92-b87b52e3091z"))
    }

    // MARK: - Base64 56-Byte GR IV Slot Round-Trip

    func testBase64FiftySixByteGr4SlotRoundTrip() throws {
        let original = SimulatedGr4Peripheral.makeSlotData(
            lookId: 13, // Negative Film
            params: [
                (0, -4), (1, 3), (2, -2), (3, 4), (4, -1),
                (5, 2), (6, 1), (19, -3), (20, 2), (21, 1), (22, 2), (23, 2),
            ]
        )
        XCTAssertEqual(original.count, Gr4GattUUIDs.dataSize)
        XCTAssertEqual(original[0], 0x01)
        XCTAssertEqual(original[1], 0x00)
        XCTAssertEqual(original[2], 13)
        XCTAssertEqual(original[3], 12)

        let encoded = original.base64EncodedString()
        let decoded = try XCTUnwrap(Data(base64Encoded: encoded))

        XCTAssertEqual(decoded.count, 56)
        XCTAssertEqual(decoded, original)
        // Verify signed two's complement preservation for saturation = -4 (0xFC)
        XCTAssertEqual(decoded[4], 0)
        XCTAssertEqual(Int8(bitPattern: decoded[5]), -4)
    }

    // MARK: - SimulatedGr4Peripheral Lifecycle, Read, Write, Readback & Disconnect

    func testSimulatedGr4PeripheralReadWriteReadbackAndDisconnect() throws {
        let gr4 = SimulatedGr4Peripheral()

        // Disconnected reads must fail with .notConnected
        XCTAssertThrowsError(
            try gr4.readCharacteristic(
                service: Gr4GattUUIDs.shootingService,
                characteristic: Gr4GattUUIDs.slotData[1]!
            )
        ) { error in
            XCTAssertEqual(error as? SimulatedGr4Error, .notConnected)
        }

        gr4.connect()
        XCTAssertTrue(gr4.isConnected)
        XCTAssertTrue(gr4.hasService(Gr4GattUUIDs.shootingService))
        XCTAssertTrue(gr4.hasService(Gr4GattUUIDs.controlService))

        // Verify all 3 default slots have exact GR IV sizes and header magic
        for slot in 1...3 {
            let nameData = try gr4.readCharacteristic(
                service: Gr4GattUUIDs.shootingService,
                characteristic: Gr4GattUUIDs.slotNames[slot]!
            )
            let slotData = try gr4.readCharacteristic(
                service: Gr4GattUUIDs.shootingService,
                characteristic: Gr4GattUUIDs.slotData[slot]!
            )
            XCTAssertEqual(nameData.count, Gr4GattUUIDs.nameSize)
            XCTAssertEqual(slotData.count, Gr4GattUUIDs.dataSize)
            XCTAssertEqual(slotData[0], 1)
            XCTAssertEqual(slotData[1], 0)
        }

        // Register client name via Control Service (matches Gr4Session.unlock)
        let clientName = Data("colorful-web".utf8)
        try gr4.writeCharacteristic(
            service: Gr4GattUUIDs.controlService,
            characteristic: Gr4GattUUIDs.deviceName,
            data: clientName
        )
        XCTAssertEqual(gr4.registeredClientName, "colorful-web")

        // Write Custom 3 slot (56 bytes), name (32 bytes), and WB (1 byte), then verify exact readback
        let customPayload = SimulatedGr4Peripheral.makeSlotData(
            lookId: 14, // Cinema (Yellow)
            params: [(0, 2), (3, -1), (6, 1), (8, 2), (21, 1), (22, 1), (23, 2)]
        )
        let customName = SimulatedGr4Peripheral.encodeAsciiName("Tokyo Dusk")
        let customWb = Data([16]) // CTE

        try gr4.writeCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.slotData[3]!,
            data: customPayload
        )
        try gr4.writeCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.slotNames[3]!,
            data: customName
        )
        try gr4.writeCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.whiteBalance,
            data: customWb
        )

        let readbackData = try gr4.readCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.slotData[3]!
        )
        let readbackName = try gr4.readCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.slotNames[3]!
        )
        let readbackWb = try gr4.readCharacteristic(
            service: Gr4GattUUIDs.shootingService,
            characteristic: Gr4GattUUIDs.whiteBalance
        )

        XCTAssertEqual(readbackData, customPayload)
        XCTAssertEqual(readbackName, customName)
        XCTAssertEqual(SimulatedGr4Peripheral.decodeAsciiName(readbackName), "Tokyo Dusk")
        XCTAssertEqual(readbackWb, customWb)
        XCTAssertEqual(gr4.whiteBalanceLabel, "CTE")

        // Invalid payload length rejected
        XCTAssertThrowsError(
            try gr4.writeCharacteristic(
                service: Gr4GattUUIDs.shootingService,
                characteristic: Gr4GattUUIDs.slotData[3]!,
                data: Data(count: 10)
            )
        ) { error in
            XCTAssertEqual(error as? SimulatedGr4Error, .invalidPayloadLength(expected: 56, actual: 10))
        }

        // Disconnect prevents further GATT access
        gr4.disconnect()
        XCTAssertFalse(gr4.isConnected)
        XCTAssertThrowsError(
            try gr4.readCharacteristic(
                service: Gr4GattUUIDs.shootingService,
                characteristic: Gr4GattUUIDs.whiteBalance
            )
        ) { error in
            XCTAssertEqual(error as? SimulatedGr4Error, .notConnected)
        }
    }

    // MARK: - BLE Filter Matching

    func testBleDeviceFilterMatchesColorfulGr4Options() {
        let nameFilter = BleDeviceFilter(namePrefix: "GR_")
        let serviceFilter = BleDeviceFilter(services: [Gr4GattUUIDs.shootingService.uppercased()])

        XCTAssertTrue(nameFilter.matches(deviceName: "GR_IV_SIM", advertisedServiceUUIDs: []))
        XCTAssertTrue(nameFilter.matches(deviceName: "GR_1234", advertisedServiceUUIDs: []))
        XCTAssertFalse(nameFilter.matches(deviceName: "Sony A7C", advertisedServiceUUIDs: []))

        XCTAssertTrue(serviceFilter.matches(deviceName: nil, advertisedServiceUUIDs: [Gr4GattUUIDs.shootingService]))
        XCTAssertFalse(serviceFilter.matches(deviceName: "GR_IV", advertisedServiceUUIDs: []))
    }

    // MARK: - AppCatalog & LaunchOptions

    func testAppCatalogUrlsAndMatching() {
        let ids = Set(AppCatalog.all.map(\.id))
        XCTAssertEqual(ids.count, AppCatalog.all.count, "AppCatalog IDs must be unique")

        for app in AppCatalog.all {
            XCTAssertEqual(app.url.scheme, "https", "\(app.name) must use https")
            XCTAssertTrue(
                BleOriginPolicy.isAllowed(url: app.url),
                "\(app.name) URL (\(app.url)) should be a valid Cozy Commons origin"
            )
            XCTAssertFalse(app.name.isEmpty)
            XCTAssertFalse(app.subtitle.isEmpty)
            XCTAssertFalse(app.systemImage.isEmpty)
        }

        XCTAssertEqual(
            AppCatalog.match(url: URL(string: "https://colorful.cozycommons.dev/studio")!)?.id,
            "colorful"
        )
        XCTAssertEqual(
            AppCatalog.match(url: URL(string: "https://cozycommons.dev/trips/tokyo-2026")!)?.id,
            "trips"
        )
        XCTAssertEqual(
            AppCatalog.match(url: URL(string: "https://cozycommons.dev/")!)?.id,
            "home"
        )
        XCTAssertNil(AppCatalog.match(url: URL(string: "https://example.com")!))
    }

    func testLaunchOptionsParsing() {
        let parsed = LaunchOptions.parse(arguments: [
            "CozyCommons",
            "--initial-url", "http://127.0.0.1:5173/studio",
            "--sim-gr4",
        ])
        XCTAssertEqual(parsed.initialURL.absoluteString, "http://127.0.0.1:5173/studio")
        XCTAssertTrue(parsed.enableSimulatedGr4)

        let equalsParsed = LaunchOptions.parse(arguments: [
            "CozyCommons",
            "--initial-url=https://colorful.cozycommons.dev/",
        ])
        XCTAssertEqual(equalsParsed.initialURL.absoluteString, "https://colorful.cozycommons.dev/")
        XCTAssertFalse(equalsParsed.enableSimulatedGr4)
    }

    func testBlePolyfillScriptContainsRequiredContractSymbols() {
        let script = BlePolyfillScript.source
        XCTAssertTrue(script.contains("window.cozyNative"))
        XCTAssertTrue(script.contains("requestDevice"))
        XCTAssertTrue(script.contains("gattserverdisconnected"))
        XCTAssertTrue(script.contains("getPrimaryService"))
        XCTAssertTrue(script.contains("getCharacteristic"))
        XCTAssertTrue(script.contains("readValue"))
        XCTAssertTrue(script.contains("writeValueWithResponse"))
        XCTAssertTrue(script.contains("writeValue"))
    }

    // MARK: - Live WKWebView End-to-End Integration Tests

    @MainActor
    func testWebViewBridgeBlocksDisallowedOrigin() async throws {
        let bridge = BluetoothBridge(enableSimulatedGr4: true)
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(BlePolyfillScript.makeUserScript())
        let handler = TestScriptHandler { msg in
            Task { @MainActor in bridge.handleScriptMessage(msg) }
        }
        config.userContentController.add(handler, name: BlePolyfillScript.bleHandlerName)

        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
        bridge.webView = webView
        let navWaiter = TestNavigationWaiter()
        webView.navigationDelegate = navWaiter

        await withCheckedContinuation { continuation in
            navWaiter.continuation = continuation
            webView.loadHTMLString("<!doctype html><html><body>Untrusted</body></html>", baseURL: URL(string: "https://example.com/")!)
        }

        let result = try await webView.evaluateJavaScript("({ hasBle: Boolean(navigator.bluetooth), hasNative: Boolean(window.cozyNative) })") as? [String: Any]
        XCTAssertEqual(result?["hasBle"] as? Bool, false)
        XCTAssertEqual(result?["hasNative"] as? Bool, false)

        config.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.bleHandlerName)
    }

    @MainActor
    func testWebViewBridgeEndToEndSimulatedGr4Flow() async throws {
        let bridge = BluetoothBridge(enableSimulatedGr4: true)
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(BlePolyfillScript.makeUserScript())
        let handler = TestScriptHandler { msg in
            Task { @MainActor in bridge.handleScriptMessage(msg) }
        }
        config.userContentController.add(handler, name: BlePolyfillScript.bleHandlerName)

        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
        bridge.webView = webView
        let navWaiter = TestNavigationWaiter()
        webView.navigationDelegate = navWaiter

        // Automatically select GR_IV_SIM once requestDevice() presents the picker.
        var pickerCancellable: AnyCancellable?
        pickerCancellable = bridge.$isPickerPresented.sink { presented in
            guard presented else { return }
            Task { @MainActor in
                if let sim = bridge.discoveredDevices.first(where: { $0.isSimulated }) {
                    bridge.selectDevice(sim)
                }
            }
        }
        defer {
            pickerCancellable?.cancel()
            config.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.bleHandlerName)
        }

        await withCheckedContinuation { continuation in
            navWaiter.continuation = continuation
            webView.loadHTMLString(
                "<!doctype html><html><body>Colorful GR IV Test</body></html>",
                baseURL: URL(string: "https://colorful.cozycommons.dev/")!
            )
        }

        let jsFlow = """
        const nativePlatform = window.cozyNative ? window.cozyNative.platform : null;
        const device = await navigator.bluetooth.requestDevice({
          filters: [{ namePrefix: 'GR_' }, { services: ['9f00f387-8345-4bbc-8b92-b87b52e3091a'] }],
          optionalServices: ['9f00f387-8345-4bbc-8b92-b87b52e3091a', '0f291746-0c80-4726-87a7-3c501fd3b4b6'],
        });

        let disconnectEvents = 0;
        device.addEventListener('gattserverdisconnected', () => { disconnectEvents += 1; });

        await device.gatt.connect();
        const connectedAfterConnect = device.gatt.connected;

        // Register client via Control Service (matches Gr4Session.unlock)
        const control = await device.gatt.getPrimaryService('0f291746-0c80-4726-87a7-3c501fd3b4b6');
        const nameChar = await control.getCharacteristic('fe3a32f8-a189-42de-a391-bc81ae4daa76');
        await nameChar.writeValueWithResponse(new TextEncoder().encode('colorful-web'));

        // Read & write Custom 3 56-byte slot via Shooting Service
        const shooting = await device.gatt.getPrimaryService('9f00f387-8345-4bbc-8b92-b87b52e3091a');
        const slot3Char = await shooting.getCharacteristic('cd879e7a-ab9f-4c58-90ed-689bae67ef8e');
        const beforeView = await slot3Char.readValue();
        const beforeLen = beforeView.byteLength;
        const beforeLook = beforeView.getUint8(2);

        const nextSlot = new Uint8Array(56);
        nextSlot[0] = 1;
        nextSlot[1] = 0;
        nextSlot[2] = 14; // Cinema (Yellow)
        nextSlot[3] = 2;
        nextSlot[4] = 0;
        nextSlot[5] = 254; // -2
        nextSlot[6] = 3;
        nextSlot[7] = 2;
        await slot3Char.writeValueWithResponse(nextSlot);

        const afterView = await slot3Char.readValue();
        const afterBytes = new Uint8Array(afterView.buffer, afterView.byteOffset, afterView.byteLength);
        const exactMatch = afterBytes.length === 56 && afterBytes.every((b, i) => b === nextSlot[i]);

        device.gatt.disconnect();
        const connectedAfterDisconnect = device.gatt.connected;

        return {
          nativePlatform,
          deviceName: device.name,
          connectedAfterConnect,
          beforeLen,
          beforeLook,
          exactMatch,
          connectedAfterDisconnect,
          disconnectEvents,
        };
        """

        let rawResult: Any = try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(jsFlow, arguments: [:], in: nil, in: .page) { result in
                continuation.resume(with: result)
            }
        }
        let result = rawResult as? [String: Any]
        XCTAssertEqual(result?["nativePlatform"] as? String, "ios")
        XCTAssertEqual(result?["deviceName"] as? String, "GR_IV_SIM")
        XCTAssertEqual(result?["connectedAfterConnect"] as? Bool, true)
        XCTAssertEqual(result?["beforeLen"] as? Int, 56)
        XCTAssertEqual(result?["beforeLook"] as? Int, 5)
        XCTAssertEqual(result?["exactMatch"] as? Bool, true)
        XCTAssertEqual(result?["connectedAfterDisconnect"] as? Bool, false)
        XCTAssertEqual(result?["disconnectEvents"] as? Int, 1)
        XCTAssertEqual(bridge.simulatedGr4.registeredClientName, "colorful-web")
    }

    // MARK: - Regression Tests (Astra Review Fixes)

    @MainActor
    func testOnceCompletionInvokesExactlyOnceAndFallsBackOnDeinit() {
        // 1. Explicit invoke runs once; second invoke and deinit do not re-invoke.
        var explicitValues: [Bool] = []
        do {
            let once = OnceCompletion<Bool>(fallback: false) { explicitValues.append($0) }
            once.invoke(true)
            once.invoke(false)
            once.invokeFallback()
        }
        XCTAssertEqual(explicitValues, [true])

        // 2. Deallocation without invoke triggers fallback exactly once.
        var fallbackValues: [Bool] = []
        do {
            _ = OnceCompletion<Bool>(fallback: false) { fallbackValues.append($0) }
        }
        XCTAssertEqual(fallbackValues, [false])

        // 3. Optional prompt fallback & Void alert completion.
        var promptValues: [String?] = []
        do {
            _ = OnceCompletion<String?>(fallback: nil) { promptValues.append($0) }
        }
        XCTAssertEqual(promptValues.count, 1)
        XCTAssertNil(promptValues[0])

        var alertCalls = 0
        do {
            let once = OnceCompletion { alertCalls += 1 }
            once.invoke()
            once.invoke()
        }
        XCTAssertEqual(alertCalls, 1)
    }

    @MainActor
    func testBluetoothBridgeAdapterResetRejectsRealPendingClearsCachesAndPreservesSimulator() {
        let bridge = BluetoothBridge(enableSimulatedGr4: false)
        var responses: [[String: Any]] = []
        var events: [[String: Any]] = []
        bridge.onBridgeResponseForTesting = { responses.append($0) }
        bridge.onBridgeEventForTesting = { events.append($0) }

        let realId = "11111111-2222-3333-4444-555555555555"
        bridge.registerRealPeripheralStateForTesting(
            deviceId: realId,
            name: "GR_IV_REAL",
            pendingConnectId: 10,
            pendingReadCharUuid: Gr4GattUUIDs.slotData[1]!,
            pendingReadId: 11,
            pendingWriteCharUuid: Gr4GattUUIDs.whiteBalance,
            pendingWriteId: 12,
            pendingScanId: 13
        )
        bridge.enqueueServiceDiscovery(
            deviceId: realId,
            serviceUuid: Gr4GattUUIDs.shootingService,
            pending: .init(id: 14, frame: nil)
        )
        bridge.enqueueCharacteristicDiscovery(
            deviceId: realId,
            serviceUuid: Gr4GattUUIDs.shootingService,
            characteristicUuid: Gr4GattUUIDs.slotData[3]!,
            pending: .init(id: 15, frame: nil)
        )

        bridge.handleCentralStateTransition(.poweredOff)

        XCTAssertEqual(bridge.centralState, .poweredOff)
        XCTAssertNil(bridge.connectedDevice)
        XCTAssertFalse(bridge.isPickerPresented)
        XCTAssertFalse(bridge.isScanning)
        XCTAssertTrue(bridge.discoveredDevices.isEmpty)

        // All 6 pending real-peripheral requests must be rejected with NetworkError.
        let rejectedIds = Set(responses.compactMap { payload -> Int? in
            guard (payload["ok"] as? Bool) == false,
                  let err = payload["error"] as? [String: Any],
                  (err["name"] as? String) == "NetworkError" else {
                return nil
            }
            return payload["id"] as? Int
        })
        XCTAssertEqual(rejectedIds, Set([10, 11, 12, 13, 14, 15]))

        // gattserverdisconnected must be emitted for the dropped real peripheral.
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events[0]["type"] as? String, "gattserverdisconnected")
        XCTAssertEqual(events[0]["deviceId"] as? String, realId)

        // Now verify .resetting drops real peripherals while leaving Simulated GR IV intact.
        responses.removeAll()
        events.removeAll()
        bridge.isSimulatedGr4Enabled = true
        bridge.simulatedGr4.connect()
        bridge.registerRealPeripheralStateForTesting(
            deviceId: realId,
            name: "GR_IV_REAL",
            pendingReadCharUuid: Gr4GattUUIDs.whiteBalance,
            pendingReadId: 20
        )

        bridge.handleCentralStateTransition(.resetting)

        XCTAssertEqual(bridge.centralState, .resetting)
        XCTAssertTrue(bridge.simulatedGr4.isConnected, "Simulated GR IV must remain untouched on real adapter reset")
        XCTAssertEqual(responses.count, 1)
        XCTAssertEqual(responses[0]["id"] as? Int, 20)
        XCTAssertEqual(responses[0]["ok"] as? Bool, false)
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events[0]["deviceId"] as? String, realId)

        // Also verify .poweredOn -> .unknown invalidates real state and pending ops while keeping simulator intact.
        responses.removeAll()
        events.removeAll()
        bridge.handleCentralStateTransition(.poweredOn)
        bridge.registerRealPeripheralStateForTesting(
            deviceId: realId,
            name: "GR_IV_REAL",
            pendingReadCharUuid: Gr4GattUUIDs.whiteBalance,
            pendingReadId: 21
        )
        bridge.handleCentralStateTransition(.unknown)
        XCTAssertEqual(bridge.centralState, .unknown)
        XCTAssertFalse(bridge.isScanning)
        XCTAssertTrue(bridge.simulatedGr4.isConnected)
        XCTAssertEqual(responses.count, 1)
        XCTAssertEqual(responses[0]["id"] as? Int, 21)
        XCTAssertEqual(responses[0]["ok"] as? Bool, false)
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events[0]["deviceId"] as? String, realId)
    }

    @MainActor
    func testBluetoothBridgeSerializesConcurrentDiscoveryRequests() {
        let bridge = BluetoothBridge(enableSimulatedGr4: false)
        var responses: [Int: [String: Any]] = [:]
        bridge.onBridgeResponseForTesting = { payload in
            if let id = payload["id"] as? Int {
                responses[id] = payload
            }
        }

        let deviceId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        let serviceUuid = Gr4GattUUIDs.shootingService
        let char1 = Gr4GattUUIDs.slotData[1]!
        let char2 = Gr4GattUUIDs.slotData[2]!

        // Enqueue two concurrent characteristic discoveries on the same peripheral/service.
        let startFirst = bridge.enqueueCharacteristicDiscovery(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            characteristicUuid: char1,
            pending: .init(id: 101, frame: nil)
        )
        let startSecond = bridge.enqueueCharacteristicDiscovery(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            characteristicUuid: char2,
            pending: .init(id: 102, frame: nil)
        )
        XCTAssertTrue(startFirst, "First discovery should start immediately")
        XCTAssertFalse(startSecond, "Second concurrent discovery must wait in FIFO queue")

        // First CoreBluetooth callback only returns char1.
        var kickedOff: [String] = []
        bridge.completeCharacteristicDiscoveryHead(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            discoveredUUIDs: [char1],
            errorMessage: nil
        ) { nextUuid in
            kickedOff.append(nextUuid)
        }

        XCTAssertEqual(responses[101]?["ok"] as? Bool, true)
        XCTAssertEqual((responses[101]?["result"] as? [String: Any])?["uuid"] as? String, char1)
        XCTAssertNil(responses[102], "Second discovery must NOT prematurely reject with NotFoundError")
        XCTAssertEqual(kickedOff, [char2], "Queue must immediately kick off the next characteristic UUID")

        // Second CoreBluetooth callback returns char1 + char2.
        bridge.completeCharacteristicDiscoveryHead(
            deviceId: deviceId,
            serviceUuid: serviceUuid,
            discoveredUUIDs: [char1, char2],
            errorMessage: nil
        ) { nextUuid in
            kickedOff.append(nextUuid)
        }

        XCTAssertEqual(responses[102]?["ok"] as? Bool, true)
        XCTAssertEqual((responses[102]?["result"] as? [String: Any])?["uuid"] as? String, char2)
        XCTAssertEqual(kickedOff, [char2])

        // Also verify service discovery queue serializes two concurrent distinct services.
        let startSvc1 = bridge.enqueueServiceDiscovery(
            deviceId: deviceId,
            serviceUuid: Gr4GattUUIDs.shootingService,
            pending: .init(id: 201, frame: nil)
        )
        let startSvc2 = bridge.enqueueServiceDiscovery(
            deviceId: deviceId,
            serviceUuid: Gr4GattUUIDs.controlService,
            pending: .init(id: 202, frame: nil)
        )
        XCTAssertTrue(startSvc1)
        XCTAssertFalse(startSvc2)

        var kickedServices: [String] = []
        bridge.completeServiceDiscoveryHead(
            deviceId: deviceId,
            discoveredUUIDs: [Gr4GattUUIDs.shootingService],
            errorMessage: nil
        ) { nextUuid in
            kickedServices.append(nextUuid)
        }
        XCTAssertEqual(responses[201]?["ok"] as? Bool, true)
        XCTAssertNil(responses[202])
        XCTAssertEqual(kickedServices, [Gr4GattUUIDs.controlService])

        bridge.completeServiceDiscoveryHead(
            deviceId: deviceId,
            discoveredUUIDs: [Gr4GattUUIDs.shootingService, Gr4GattUUIDs.controlService],
            errorMessage: nil
        ) { nextUuid in
            kickedServices.append(nextUuid)
        }
        XCTAssertEqual(responses[202]?["ok"] as? Bool, true)
    }

    @MainActor
    func testWebViewLateConnectReplyAfterDisconnectRejectsAndStaysDisconnected() async throws {
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(BlePolyfillScript.makeUserScript())

        var webViewRef: WKWebView?
        var heldConnectRequestId: Int?
        var disconnectCount = 0

        func replyToJS(_ payload: [String: Any]) {
            guard let webView = webViewRef,
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else {
                return
            }
            webView.evaluateJavaScript("window.__cozyBleBridge.onResponse(\(json));", completionHandler: nil)
        }

        let handler = TestScriptHandler { message in
            guard let body = message.body as? [String: Any],
                  let action = body["action"] as? String else {
                return
            }
            let id = body["id"] as? Int ?? 0
            switch action {
            case "requestDevice":
                replyToJS([
                    "id": id,
                    "ok": true,
                    "result": ["id": SimulatedGr4Peripheral.defaultDeviceId, "name": "GR_IV_SIM"],
                ])
            case "connect":
                // Hold the connect reply until JS calls disconnect() while connect() is still in-flight.
                heldConnectRequestId = id
            case "disconnect":
                disconnectCount += 1
                if disconnectCount == 1, let staleConnectId = heldConnectRequestId {
                    heldConnectRequestId = nil
                    // Deliver a late successful native connect reply AFTER JS already disconnected!
                    DispatchQueue.main.async {
                        replyToJS([
                            "id": staleConnectId,
                            "ok": true,
                            "result": ["connected": true],
                        ])
                    }
                }
            default:
                break
            }
        }
        config.userContentController.add(handler, name: BlePolyfillScript.bleHandlerName)
        defer {
            config.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.bleHandlerName)
        }

        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
        webViewRef = webView
        let navWaiter = TestNavigationWaiter()
        webView.navigationDelegate = navWaiter

        await withCheckedContinuation { continuation in
            navWaiter.continuation = continuation
            webView.loadHTMLString(
                "<!doctype html><html><body>Late Connect Test</body></html>",
                baseURL: URL(string: "https://colorful.cozycommons.dev/")!
            )
        }

        let jsFlow = """
        const device = await navigator.bluetooth.requestDevice({
          filters: [{ namePrefix: 'GR_' }],
        });
        const connectPromise = device.gatt.connect();
        // Yield one microtask so the native 'connect' request is in-flight, then disconnect!
        await Promise.resolve();
        device.gatt.disconnect();

        let connectOutcome = 'resolved';
        let errorName = null;
        try {
          await connectPromise;
        } catch (err) {
          connectOutcome = 'rejected';
          errorName = err && err.name ? err.name : String(err);
        }

        return {
          connectOutcome,
          errorName,
          connectedAfter: device.gatt.connected,
        };
        """

        let rawResult: Any = try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(jsFlow, arguments: [:], in: nil, in: .page) { result in
                continuation.resume(with: result)
            }
        }
        let result = rawResult as? [String: Any]
        XCTAssertEqual(result?["connectOutcome"] as? String, "rejected")
        XCTAssertEqual(result?["errorName"] as? String, "AbortError")
        XCTAssertEqual(result?["connectedAfter"] as? Bool, false)
        // 1st disconnect from user calling gatt.disconnect(), 2nd cleanup disconnect on late connect reply.
        XCTAssertEqual(disconnectCount, 2)
    }

    @MainActor
    func testWebViewStaleConnectReplyDoesNotDisconnectNewerEstablishedConnection() async throws {
        let config = WKWebViewConfiguration()
        config.userContentController.addUserScript(BlePolyfillScript.makeUserScript())

        var webViewRef: WKWebView?
        var connectIds: [Int] = []
        var disconnectCount = 0

        func replyToJS(_ payload: [String: Any]) {
            guard let webView = webViewRef,
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else {
                return
            }
            webView.evaluateJavaScript("window.__cozyBleBridge.onResponse(\(json));", completionHandler: nil)
        }

        let handler = TestScriptHandler { message in
            guard let body = message.body as? [String: Any],
                  let action = body["action"] as? String else {
                return
            }
            let id = body["id"] as? Int ?? 0
            switch action {
            case "requestDevice":
                replyToJS([
                    "id": id,
                    "ok": true,
                    "result": ["id": SimulatedGr4Peripheral.defaultDeviceId, "name": "GR_IV_SIM"],
                ])
            case "connect":
                connectIds.append(id)
                if connectIds.count == 2 {
                    let firstId = connectIds[0]
                    let secondId = connectIds[1]
                    // Resolve B first, THEN deliver stale reply for A!
                    DispatchQueue.main.async {
                        replyToJS(["id": secondId, "ok": true, "result": ["connected": true]])
                        DispatchQueue.main.async {
                            replyToJS(["id": firstId, "ok": true, "result": ["connected": true]])
                        }
                    }
                }
            case "disconnect":
                disconnectCount += 1
            default:
                break
            }
        }
        config.userContentController.add(handler, name: BlePolyfillScript.bleHandlerName)
        defer {
            config.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.bleHandlerName)
        }

        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
        webViewRef = webView
        let navWaiter = TestNavigationWaiter()
        webView.navigationDelegate = navWaiter

        await withCheckedContinuation { continuation in
            navWaiter.continuation = continuation
            webView.loadHTMLString(
                "<!doctype html><html><body>Stale Connect B Test</body></html>",
                baseURL: URL(string: "https://colorful.cozycommons.dev/")!
            )
        }

        let jsFlow = """
        const device = await navigator.bluetooth.requestDevice({
          filters: [{ namePrefix: 'GR_' }],
        });
        const connectA = device.gatt.connect();
        await Promise.resolve();
        device.gatt.disconnect();
        const connectB = device.gatt.connect();

        await connectB;
        let aOutcome = 'resolved';
        let aError = null;
        try {
          await connectA;
        } catch (err) {
          aOutcome = 'rejected';
          aError = err && err.name ? err.name : String(err);
        }

        return {
          aOutcome,
          aError,
          connectedAfter: device.gatt.connected,
        };
        """

        let rawResult: Any = try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(jsFlow, arguments: [:], in: nil, in: .page) { result in
                continuation.resume(with: result)
            }
        }
        let result = rawResult as? [String: Any]
        XCTAssertEqual(result?["aOutcome"] as? String, "rejected")
        XCTAssertEqual(result?["aError"] as? String, "AbortError")
        XCTAssertEqual(result?["connectedAfter"] as? Bool, true)
        // Only the 1 explicit user disconnect before connectB; stale connectA MUST NOT post another disconnect!
        XCTAssertEqual(disconnectCount, 1)
    }

    // MARK: - NativeAuthPolicy & NativeAuthCoordinator

    func testNativeAuthPolicyHostedAppHostsAndLoginRewriting() {
        XCTAssertTrue(NativeAuthPolicy.isHostedAppHost("colorful.cozycommons.dev"))
        XCTAssertTrue(NativeAuthPolicy.isHostedAppHost("WORKOUT.COZYCOMMONS.DEV"))
        XCTAssertTrue(NativeAuthPolicy.isHostedAppHost("run--preview.cozycommons.dev"))

        // Reject root domain, reserved platform hosts, multi-level subdomains, and lookalikes
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("cozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("apps.cozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("api.cozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("www.cozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("a.b.cozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("evilcozycommons.dev"))
        XCTAssertFalse(NativeAuthPolicy.isHostedAppHost("-bad.cozycommons.dev"))

        // Bare /_commons/login rewrites to add client=cozy-ios while preserving return_to
        let bare = URL(string: "https://colorful.cozycommons.dev/_commons/login?return_to=%2F%3Fview%3Dstudio")!
        let rewritten = NativeAuthPolicy.rewriteAppLoginURLIfNeeded(bare)
        XCTAssertNotNil(rewritten)
        let components = URLComponents(url: rewritten!, resolvingAgainstBaseURL: false)
        XCTAssertEqual(components?.queryItems?.first(where: { $0.name == "client" })?.value, "cozy-ios")
        XCTAssertEqual(components?.queryItems?.first(where: { $0.name == "return_to" })?.value, "/?view=studio")

        // Already rewritten login URL returns nil so WKWebView sends the request and stores the cookie
        XCTAssertNil(NativeAuthPolicy.rewriteAppLoginURLIfNeeded(rewritten!))
        XCTAssertEqual(NativeAuthPolicy.hostedAppLoginHost(for: rewritten!), "colorful.cozycommons.dev")

        // Duplicate or wrong client gets normalized
        let wrongClient = URL(string: "https://colorful.cozycommons.dev/_commons/login?client=evil&client=cozy-ios")!
        let normalized = NativeAuthPolicy.rewriteAppLoginURLIfNeeded(wrongClient)
        XCTAssertNotNil(normalized)
        let normClients = URLComponents(url: normalized!, resolvingAgainstBaseURL: false)?
            .queryItems?.filter { $0.name == "client" }
        XCTAssertEqual(normClients?.count, 1)
        XCTAssertEqual(normClients?.first?.value, "cozy-ios")

        // Portal, non-HTTPS, non-443 port, and credentialed URLs are never rewritten
        XCTAssertNil(NativeAuthPolicy.rewriteAppLoginURLIfNeeded(URL(string: "https://apps.cozycommons.dev/_commons/login")!))
        XCTAssertNil(NativeAuthPolicy.rewriteAppLoginURLIfNeeded(URL(string: "http://colorful.cozycommons.dev/_commons/login")!))
        XCTAssertNil(NativeAuthPolicy.rewriteAppLoginURLIfNeeded(URL(string: "https://colorful.cozycommons.dev:8443/_commons/login")!))
        XCTAssertNil(NativeAuthPolicy.rewriteAppLoginURLIfNeeded(URL(string: "https://user@colorful.cozycommons.dev/_commons/login")!))
    }

    func testNativeAuthPolicyPortalAuthorizeAndCallbackValidation() {
        let authorize = URL(
            string: "https://apps.cozycommons.dev/_commons/authorize?target=colorful.cozycommons.dev&state=abc123&client=cozy-ios"
        )!

        // Matches when expectedAppHost equals target
        XCTAssertEqual(
            NativeAuthPolicy.extractPortalAuthorizeTarget(authorize, expectedAppHost: "colorful.cozycommons.dev"),
            "colorful.cozycommons.dev"
        )
        // Rejects unsolicited (nil expectedAppHost) or mismatched host
        XCTAssertNil(NativeAuthPolicy.extractPortalAuthorizeTarget(authorize, expectedAppHost: nil))
        XCTAssertNil(NativeAuthPolicy.extractPortalAuthorizeTarget(authorize, expectedAppHost: "workout.cozycommons.dev"))
        // Rejects wrong client, missing state, or non-portal host
        XCTAssertNil(NativeAuthPolicy.extractPortalAuthorizeTarget(
            URL(string: "https://apps.cozycommons.dev/_commons/authorize?target=colorful.cozycommons.dev&state=abc&client=ios")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.extractPortalAuthorizeTarget(
            URL(string: "https://apps.cozycommons.dev/_commons/authorize?target=colorful.cozycommons.dev&client=cozy-ios")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.extractPortalAuthorizeTarget(
            URL(string: "https://evil.example/_commons/authorize?target=colorful.cozycommons.dev&state=abc&client=cozy-ios")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))

        // Valid callback URL builds host-bound /_commons/complete?code=...
        let validCallback = URL(string: "cozycommons-signin://complete?code=AbCdEf0123456789_-XYZ")!
        XCTAssertEqual(
            NativeAuthPolicy.buildCompleteURL(callbackURL: validCallback, expectedAppHost: "colorful.cozycommons.dev")?.absoluteString,
            "https://colorful.cozycommons.dev/_commons/complete?code=AbCdEf0123456789_-XYZ"
        )

        // Rejects wrong scheme, host, path, missing/bad/duplicate code, or invalid target host
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: URL(string: "evil://complete?code=abc123")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: URL(string: "cozycommons-signin://other?code=abc123")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: URL(string: "cozycommons-signin://complete/extra?code=abc123")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: URL(string: "cozycommons-signin://complete?code=bad%2Fcode")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: URL(string: "cozycommons-signin://complete?code=a&code=b")!,
            expectedAppHost: "colorful.cozycommons.dev"
        ))
        XCTAssertNil(NativeAuthPolicy.buildCompleteURL(
            callbackURL: validCallback,
            expectedAppHost: "apps.cozycommons.dev"
        ))

        // Embedded Google OAuth detection
        XCTAssertTrue(NativeAuthPolicy.isBlockedEmbeddedGoogleOAuthURL(
            URL(string: "https://accounts.google.com/o/oauth2/v2/auth?client_id=123")!
        ))
        XCTAssertTrue(NativeAuthPolicy.isBlockedEmbeddedGoogleOAuthURL(
            URL(string: "https://accounts.google.com/signin/oauth/identifier")!
        ))
        XCTAssertFalse(NativeAuthPolicy.isBlockedEmbeddedGoogleOAuthURL(
            URL(string: "https://colorful.cozycommons.dev/")!
        ))
    }

    @MainActor
    func testNativeAuthCoordinatorCompletionCancellationAndEpochIsolation() {
        var callbacks: [@MainActor (URL?, Error?) -> Void] = []
        var cancelCount = 0

        let coordinator = NativeAuthCoordinator { _, scheme, completion in
            XCTAssertEqual(scheme, NativeAuthPolicy.callbackScheme)
            callbacks.append(completion)
            return { cancelCount += 1 }
        }

        let authorizeA = URL(
            string: "https://apps.cozycommons.dev/_commons/authorize?target=colorful.cozycommons.dev&state=s1&client=cozy-ios"
        )!
        let authorizeB = URL(
            string: "https://apps.cozycommons.dev/_commons/authorize?target=workout.cozycommons.dev&state=s2&client=cozy-ios"
        )!

        var outcomesA: [NativeAuthOutcome] = []
        var outcomesB: [NativeAuthOutcome] = []

        // Start session A, then supersede it with session B before A completes.
        coordinator.startSignIn(authorizeURL: authorizeA, expectedAppHost: "colorful.cozycommons.dev", anchorWindow: nil) {
            outcomesA.append($0)
        }
        coordinator.startSignIn(authorizeURL: authorizeB, expectedAppHost: "workout.cozycommons.dev", anchorWindow: nil) {
            outcomesB.append($0)
        }
        XCTAssertEqual(cancelCount, 1, "Starting session B must cancel session A")
        XCTAssertEqual(callbacks.count, 2)

        // Late callback from stale session A must be ignored completely.
        callbacks[0](URL(string: "cozycommons-signin://complete?code=staleTicket123")!, nil)
        XCTAssertTrue(outcomesA.isEmpty)
        XCTAssertTrue(outcomesB.isEmpty)

        // Valid callback for active session B delivers exact host-bound /_commons/complete URL.
        callbacks[1](URL(string: "cozycommons-signin://complete?code=freshTicket456")!, nil)
        XCTAssertEqual(
            outcomesB,
            [.completed(URL(string: "https://workout.cozycommons.dev/_commons/complete?code=freshTicket456")!)]
        )

        // User-cancelled ASWebAuthenticationSession reports .cancelled cleanly.
        var cancelOutcomes: [NativeAuthOutcome] = []
        coordinator.startSignIn(authorizeURL: authorizeA, expectedAppHost: "colorful.cozycommons.dev", anchorWindow: nil) {
            cancelOutcomes.append($0)
        }
        let cancelledErr = NSError(
            domain: ASWebAuthenticationSessionErrorDomain,
            code: ASWebAuthenticationSessionError.canceledLogin.rawValue
        )
        callbacks[2](nil, cancelledErr)
        XCTAssertEqual(cancelOutcomes, [.cancelled])

        // Invalid callback URL fails cleanly.
        var badOutcomes: [NativeAuthOutcome] = []
        coordinator.startSignIn(authorizeURL: authorizeA, expectedAppHost: "colorful.cozycommons.dev", anchorWindow: nil) {
            badOutcomes.append($0)
        }
        callbacks[3](URL(string: "cozycommons-signin://complete?code=bad/slash")!, nil)
        if case .failed = badOutcomes.first {
            XCTAssertEqual(badOutcomes.count, 1)
        } else {
            XCTFail("Expected .failed outcome for malformed callback")
        }
    }

    @MainActor
    func testWebViewRetains307SetCookieWhenRedirectIsCancelledInDecidePolicy() async throws {
        // Minimal loopback HTTP/1.1 server proving that WKWebView retains an HttpOnly
        // cookie set on a 307 redirect response even when decidePolicyFor cancels the
        // redirected navigation (matching /_commons/login?client=cozy-ios -> cancel authorize
        // -> load /_commons/complete?code=...).
        let listener = try NWListener(using: .tcp, on: .any)
        let serverQueue = DispatchQueue(label: "cozycommons.tests.cookie-redirect")
        var observedCompleteCookies: [String] = []
        let cookieLock = NSLock()

        let portReady = XCTestExpectation(description: "Loopback listener ready")
        listener.stateUpdateHandler = { state in
            if case .ready = state {
                portReady.fulfill()
            }
        }
        listener.newConnectionHandler = { connection in
            connection.start(queue: serverQueue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                guard let data, let requestText = String(data: data, encoding: .utf8) else {
                    connection.cancel()
                    return
                }
                let lines = requestText.components(separatedBy: "\r\n")
                let firstLine = lines.first ?? ""
                let path = firstLine.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
                let cookieHeader = lines
                    .first { $0.lowercased().hasPrefix("cookie:") }?
                    .dropFirst("cookie:".count)
                    .trimmingCharacters(in: .whitespaces) ?? ""

                let response: String
                if path.hasPrefix("/_commons/login") {
                    response = [
                        "HTTP/1.1 307 Temporary Redirect",
                        "Location: /portal-authorize?client=cozy-ios",
                        "Set-Cookie: cozy-test-login=state-abc-123; Path=/; HttpOnly; SameSite=Lax",
                        "Cache-Control: no-store",
                        "Content-Length: 0",
                        "Connection: close",
                        "",
                        "",
                    ].joined(separator: "\r\n")
                } else if path.hasPrefix("/_commons/complete") {
                    cookieLock.withLock {
                        observedCompleteCookies.append(cookieHeader)
                    }
                    let body = "ok"
                    response = [
                        "HTTP/1.1 200 OK",
                        "Content-Type: text/plain",
                        "Content-Length: \(body.utf8.count)",
                        "Connection: close",
                        "",
                        body,
                    ].joined(separator: "\r\n")
                } else {
                    response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                }

                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                    connection.cancel()
                })
            }
        }
        listener.start(queue: serverQueue)
        defer { listener.cancel() }
        await fulfillment(of: [portReady], timeout: 5.0)
        let port = try XCTUnwrap(listener.port?.rawValue)

        final class RedirectCancelDelegate: NSObject, WKNavigationDelegate {
            var onInterceptAuthorize: (() -> Void)?
            var onCompleteFinished: (() -> Void)?

            func webView(
                _ webView: WKWebView,
                decidePolicyFor navigationAction: WKNavigationAction,
                decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
            ) {
                if let url = navigationAction.request.url, url.path == "/portal-authorize" {
                    decisionHandler(.cancel)
                    onInterceptAuthorize?()
                    return
                }
                decisionHandler(.allow)
            }

            func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
                if webView.url?.path == "/_commons/complete" {
                    onCompleteFinished?()
                }
            }
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
        let delegate = RedirectCancelDelegate()
        webView.navigationDelegate = delegate

        let completeExp = XCTestExpectation(description: "Complete navigation finished")
        delegate.onInterceptAuthorize = { [weak webView] in
            let completeURL = URL(string: "http://127.0.0.1:\(port)/_commons/complete?code=ticket-xyz")!
            webView?.load(URLRequest(url: completeURL))
        }
        delegate.onCompleteFinished = {
            completeExp.fulfill()
        }

        let loginURL = URL(string: "http://127.0.0.1:\(port)/_commons/login?client=cozy-ios")!
        webView.load(URLRequest(url: loginURL))
        await fulfillment(of: [completeExp], timeout: 10.0)

        let captured = cookieLock.withLock { observedCompleteCookies }
        XCTAssertEqual(captured.count, 1)
        XCTAssertTrue(
            captured[0].contains("cozy-test-login=state-abc-123"),
            "WKWebView must send the HttpOnly 307 Set-Cookie back on /_commons/complete; got: \(captured[0])"
        )
    }
}
