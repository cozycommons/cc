import Foundation
import WebKit

/// Strict origin allowlist controlling access to the native `navigator.bluetooth` bridge.
///
/// Allowed origins:
/// - `https://cozycommons.dev`
/// - `https://<subdomain>.cozycommons.dev` (any valid nested subdomain over HTTPS)
/// - `http://127.0.0.1` / `https://127.0.0.1`
/// - `http://localhost` / `https://localhost`
enum BleOriginPolicy {
    static let rootDomain = "cozycommons.dev"
    static let localHosts: Set<String> = ["127.0.0.1", "localhost"]

    /// Validates a host + protocol pair (e.g. from `WKSecurityOrigin`).
    static func isAllowed(host: String, protocol rawProtocol: String) -> Bool {
        let normalizedScheme = rawProtocol
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: ":", with: "")

        let normalizedHost = host
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        guard !normalizedHost.isEmpty, !normalizedScheme.isEmpty else {
            return false
        }

        // Reject hosts containing whitespace, path separators, credentials, ports, or trailing dots.
        guard !normalizedHost.contains(where: { $0.isWhitespace || $0 == "/" || $0 == "@" || $0 == ":" }) else {
            return false
        }

        if localHosts.contains(normalizedHost) {
            return normalizedScheme == "http" || normalizedScheme == "https"
        }

        guard normalizedScheme == "https" else {
            return false
        }

        if normalizedHost == rootDomain {
            return true
        }

        let suffix = ".\(rootDomain)"
        guard normalizedHost.hasSuffix(suffix) else {
            return false
        }

        let subdomain = String(normalizedHost.dropLast(suffix.count))
        return isValidSubdomainPrefix(subdomain)
    }

    static func isAllowed(securityOrigin: WKSecurityOrigin) -> Bool {
        isAllowed(host: securityOrigin.host, protocol: securityOrigin.protocol)
    }

    static func isAllowed(url: URL) -> Bool {
        guard let host = url.host, let scheme = url.scheme else {
            return false
        }
        return isAllowed(host: host, protocol: scheme)
    }

    private static func isValidSubdomainPrefix(_ prefix: String) -> Bool {
        guard !prefix.isEmpty else { return false }
        let labels = prefix.split(separator: ".", omittingEmptySubsequences: false)
        guard !labels.isEmpty else { return false }

        for label in labels {
            guard !label.isEmpty, label.count <= 63 else { return false }
            guard label.first != "-", label.last != "-" else { return false }
            for scalar in label.unicodeScalars {
                let valid = (scalar >= "a" && scalar <= "z")
                    || (scalar >= "0" && scalar <= "9")
                    || scalar == "-"
                if !valid {
                    return false
                }
            }
        }
        return true
    }
}

/// Canonical Bluetooth UUID normalization helper matching Web Bluetooth's lowercase 128-bit format.
enum BleUUID {
    private static let baseSuffix = "-0000-1000-8000-00805f9b34fb"

    /// Normalizes a 16-bit (`"180f"` / `"0x180f"`), 32-bit, or 128-bit UUID string to lowercase canonical 128-bit format.
    static func normalize(_ raw: String) -> String? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.hasPrefix("0x") {
            trimmed = String(trimmed.dropFirst(2))
        }

        if trimmed.count == 4, trimmed.allSatisfy(\.isHexDigit) {
            return "0000\(trimmed)\(baseSuffix)"
        }

        if trimmed.count == 8, trimmed.allSatisfy(\.isHexDigit) {
            return "\(trimmed)\(baseSuffix)"
        }

        // Standard 36-char hyphenated 128-bit UUID: 8-4-4-4-12
        let parts = trimmed.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 5,
              parts[0].count == 8,
              parts[1].count == 4,
              parts[2].count == 4,
              parts[3].count == 4,
              parts[4].count == 12,
              parts.allSatisfy({ $0.allSatisfy(\.isHexDigit) }) else {
            return nil
        }

        return trimmed
    }
}
