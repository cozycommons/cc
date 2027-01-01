import Combine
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
}
