import Foundation

/// Exact Ricoh GR IV GATT UUIDs and payload sizes matching `projects/colorful/src/core/ble.ts`.
enum Gr4GattUUIDs {
    static let shootingService = "9f00f387-8345-4bbc-8b92-b87b52e3091a"
    static let controlService = "0f291746-0c80-4726-87a7-3c501fd3b4b6"
    static let deviceName = "fe3a32f8-a189-42de-a391-bc81ae4daa76"
    static let whiteBalance = "2361f4ff-2c7e-4fc5-876b-f9b0efbc06fd"

    static let slotNames: [Int: String] = [
        1: "30adb439-1bc0-4b8e-9c8b-2bd1892ad6b0",
        2: "e799198f-cf3f-4650-9373-b15dda1b618c",
        3: "df77dd09-0a48-44aa-9664-2116d03b6fd7",
    ]

    static let slotData: [Int: String] = [
        1: "3e0673e0-1c7b-4f97-8ca6-5c2c8bc56680",
        2: "0936b04c-7269-4cef-9f34-07217d40cc55",
        3: "cd879e7a-ab9f-4c58-90ed-689bae67ef8e",
    ]

    static let nameSize = 32
    static let dataSize = 56
}

enum SimulatedGr4Error: LocalizedError, Equatable {
    case notConnected
    case serviceNotFound(String)
    case characteristicNotFound(String)
    case invalidPayloadLength(expected: Int, actual: Int)

    var errorDescription: String? {
        switch self {
        case .notConnected:
            return "GATT Server is disconnected."
        case .serviceNotFound(let uuid):
            return "No Services matching UUID \(uuid) found in Device."
        case .characteristicNotFound(let uuid):
            return "No Characteristics matching UUID \(uuid) found in Service."
        case .invalidPayloadLength(let expected, let actual):
            return "Expected \(expected) bytes, received \(actual)."
        }
    }

    var domExceptionName: String {
        switch self {
        case .notConnected:
            return "NetworkError"
        case .serviceNotFound, .characteristicNotFound:
            return "NotFoundError"
        case .invalidPayloadLength:
            return "InvalidModificationError"
        }
    }
}

struct SimulatedGr4SlotSummary: Identifiable, Equatable {
    let slot: Int
    let name: String
    let lookId: UInt8
    let lookName: String

    var id: Int { slot }
}

/// Clean in-memory Ricoh GR IV GATT peripheral simulator for iOS Simulator and offline testing.
///
/// Implements the exact Shooting Service (`9f00f387-...`), Control Service (`0f291746-...`),
/// Custom 1–3 56-byte slot payloads, 32-byte null-padded ASCII names, and 1-byte White Balance mode
/// used by `projects/colorful/src/core/bleSession.ts`.
final class SimulatedGr4Peripheral {
    static let defaultDeviceId = "sim-gr4-00000000-0000-0000-0000-000000000001"
    static let defaultDeviceName = "GR_IV_SIM"

    let id: String
    let name: String
    let advertisedServices: [String] = [Gr4GattUUIDs.shootingService]

    private(set) var isConnected: Bool = false
    private(set) var registeredClientName: String?

    private var characteristics: [String: [String: Data]] = [:]

    init(id: String = SimulatedGr4Peripheral.defaultDeviceId, name: String = SimulatedGr4Peripheral.defaultDeviceName) {
        self.id = id
        self.name = name
        reset()
    }

    func reset() {
        registeredClientName = nil

        let slot1Data = Self.makeSlotData(
            lookId: 6, // Positive Film
            params: [(0, 2), (1, 0), (2, 1), (3, 1), (4, 0), (5, -1), (6, 1), (19, -1), (20, 1)]
        )
        let slot2Data = Self.makeSlotData(
            lookId: 13, // Negative Film
            params: [(0, -1), (1, 1), (2, 0), (3, -1), (4, -1), (5, 1), (6, 0), (19, 0), (20, 0)]
        )
        let slot3Data = Self.makeSlotData(
            lookId: 5, // Hi-Contrast B&W
            params: [(2, 0), (3, 3), (4, 1), (5, -2), (6, 2), (7, 0), (19, -1), (20, 2)]
        )

        characteristics = [
            Gr4GattUUIDs.shootingService: [
                Gr4GattUUIDs.slotNames[1]!: Self.encodeAsciiName("Positive Street"),
                Gr4GattUUIDs.slotData[1]!: slot1Data,
                Gr4GattUUIDs.slotNames[2]!: Self.encodeAsciiName("Negative Warm"),
                Gr4GattUUIDs.slotData[2]!: slot2Data,
                Gr4GattUUIDs.slotNames[3]!: Self.encodeAsciiName("Hi-Contrast Mono"),
                Gr4GattUUIDs.slotData[3]!: slot3Data,
                Gr4GattUUIDs.whiteBalance: Data([0x01]), // Daylight
            ],
            Gr4GattUUIDs.controlService: [
                Gr4GattUUIDs.deviceName: Data(),
            ],
        ]
    }

    func connect() {
        isConnected = true
    }

    func disconnect() {
        isConnected = false
    }

    func hasService(_ rawUuid: String) -> Bool {
        guard let uuid = BleUUID.normalize(rawUuid) else { return false }
        return characteristics[uuid] != nil
    }

    func hasCharacteristic(service rawService: String, characteristic rawChar: String) -> Bool {
        guard let serviceUuid = BleUUID.normalize(rawService),
              let charUuid = BleUUID.normalize(rawChar) else {
            return false
        }
        return characteristics[serviceUuid]?[charUuid] != nil
    }

    func readCharacteristic(service rawService: String, characteristic rawChar: String) throws -> Data {
        guard isConnected else { throw SimulatedGr4Error.notConnected }
        guard let serviceUuid = BleUUID.normalize(rawService),
              let serviceMap = characteristics[serviceUuid] else {
            throw SimulatedGr4Error.serviceNotFound(rawService)
        }
        guard let charUuid = BleUUID.normalize(rawChar),
              let value = serviceMap[charUuid] else {
            throw SimulatedGr4Error.characteristicNotFound(rawChar)
        }
        return value
    }

    func writeCharacteristic(service rawService: String, characteristic rawChar: String, data: Data) throws {
        guard isConnected else { throw SimulatedGr4Error.notConnected }
        guard let serviceUuid = BleUUID.normalize(rawService),
              var serviceMap = characteristics[serviceUuid] else {
            throw SimulatedGr4Error.serviceNotFound(rawService)
        }
        guard let charUuid = BleUUID.normalize(rawChar),
              serviceMap[charUuid] != nil else {
            throw SimulatedGr4Error.characteristicNotFound(rawChar)
        }

        if serviceUuid == Gr4GattUUIDs.shootingService {
            if Gr4GattUUIDs.slotData.values.contains(charUuid) {
                guard data.count == Gr4GattUUIDs.dataSize else {
                    throw SimulatedGr4Error.invalidPayloadLength(expected: Gr4GattUUIDs.dataSize, actual: data.count)
                }
            } else if Gr4GattUUIDs.slotNames.values.contains(charUuid) {
                guard data.count <= Gr4GattUUIDs.nameSize else {
                    throw SimulatedGr4Error.invalidPayloadLength(expected: Gr4GattUUIDs.nameSize, actual: data.count)
                }
                var padded = Data(count: Gr4GattUUIDs.nameSize)
                padded.replaceSubrange(0..<data.count, with: data)
                serviceMap[charUuid] = padded
                characteristics[serviceUuid] = serviceMap
                return
            } else if charUuid == Gr4GattUUIDs.whiteBalance {
                guard data.count == 1 else {
                    throw SimulatedGr4Error.invalidPayloadLength(expected: 1, actual: data.count)
                }
            }
        } else if serviceUuid == Gr4GattUUIDs.controlService, charUuid == Gr4GattUUIDs.deviceName {
            registeredClientName = String(data: data, encoding: .utf8)
        }

        serviceMap[charUuid] = data
        characteristics[serviceUuid] = serviceMap
    }

    /// Snapshot of Custom 1–3 slots for display in the native BLE status sheet.
    func slotSummaries() -> [SimulatedGr4SlotSummary] {
        guard let shooting = characteristics[Gr4GattUUIDs.shootingService] else { return [] }
        return [1, 2, 3].map { slot in
            let nameBytes = shooting[Gr4GattUUIDs.slotNames[slot]!] ?? Data()
            let dataBytes = shooting[Gr4GattUUIDs.slotData[slot]!] ?? Data()
            let name = Self.decodeAsciiName(nameBytes)
            let lookId: UInt8 = dataBytes.count >= 3 ? dataBytes[2] : 0
            return SimulatedGr4SlotSummary(
                slot: slot,
                name: name.isEmpty ? "(Unnamed)" : name,
                lookId: lookId,
                lookName: Self.lookName(for: lookId)
            )
        }
    }

    var whiteBalanceLabel: String {
        let byte = characteristics[Gr4GattUUIDs.shootingService]?[Gr4GattUUIDs.whiteBalance]?.first ?? 0
        switch byte {
        case 0: return "Auto"
        case 1: return "Daylight"
        case 2: return "Shade"
        case 3: return "Cloudy"
        case 4: return "Tungsten"
        case 10: return "Color Temp"
        case 16: return "CTE"
        default: return "Mode #\(byte)"
        }
    }

    static func encodeAsciiName(_ name: String) -> Data {
        var bytes = Data(count: Gr4GattUUIDs.nameSize)
        let ascii = name.unicodeScalars
            .filter { $0.value >= 0x20 && $0.value <= 0x7E }
            .prefix(Gr4GattUUIDs.nameSize - 1)
            .map { UInt8($0.value) }
        bytes.replaceSubrange(0..<ascii.count, with: ascii)
        return bytes
    }

    static func decodeAsciiName(_ data: Data) -> String {
        let prefix = data.prefix(while: { $0 != 0 })
        let chars = prefix.map { byte -> Character in
            (byte >= 0x20 && byte <= 0x7E) ? Character(UnicodeScalar(byte)) : "?"
        }
        return String(chars).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func makeSlotData(lookId: UInt8, params: [(UInt8, Int8)]) -> Data {
        var data = Data(count: Gr4GattUUIDs.dataSize)
        data[0] = 1
        data[1] = 0
        data[2] = lookId
        let sorted = params.sorted { $0.0 < $1.0 }
        data[3] = UInt8(min(sorted.count, (Gr4GattUUIDs.dataSize - 4) / 2))
        var offset = 4
        for (pid, value) in sorted {
            guard offset + 2 <= Gr4GattUUIDs.dataSize else { break }
            data[offset] = pid
            data[offset + 1] = UInt8(bitPattern: value)
            offset += 2
        }
        return data
    }

    static func lookName(for lookId: UInt8) -> String {
        switch lookId {
        case 0: return "Standard"
        case 1: return "Vivid"
        case 2: return "Monotone"
        case 3: return "Soft Monotone"
        case 4: return "Hard Monotone"
        case 5: return "Hi-Contrast B&W"
        case 6: return "Positive Film"
        case 7: return "Bleach Bypass"
        case 8: return "Retro"
        case 9: return "HDR Tone"
        case 13: return "Negative Film"
        case 14: return "Cinema (Yellow)"
        case 15: return "Cinema (Green)"
        case 16: return "Cross Processing"
        default: return "Look #\(lookId)"
        }
    }
}
