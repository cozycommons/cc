# Cozy Commons iOS Shell (Phase 0 POC)

A thin, zero-dependency native SwiftUI + `WKWebView` iOS shell for Cozy Commons with a `CoreBluetooth` → `navigator.bluetooth` Web Bluetooth polyfill so web apps like [Colorful](https://colorful.cozycommons.dev) can talk directly to Bluetooth LE cameras (such as the Ricoh GR IV) on iPhone — with zero changes required to `projects/colorful/`.

## Highlights

- **Zero third-party dependencies** — built exclusively with Apple frameworks (`SwiftUI`, `WebKit`, `CoreBluetooth`, `UIKit`, `AuthenticationServices`, `XCTest`).
- **Native Web Bluetooth polyfill (`navigator.bluetooth`)** — bridges `requestDevice`, `gatt.connect`, `gatt.disconnect`, `gattserverdisconnected`, `getPrimaryService`, `getCharacteristic`, `readValue`, `writeValueWithResponse`, and `writeValue` directly to `CoreBluetooth`.
- **Origin-scoped bridge security** — `BleOriginPolicy` restricts `navigator.bluetooth` strictly to `https://cozycommons.dev`, `https://*.cozycommons.dev`, and local dev origins (`http(s)://127.0.0.1`, `http(s)://localhost`) on both the injected JS side and `WKScriptMessageHandler` (`frameInfo.securityOrigin`).
- **Shared persistent session** — uses `WKWebsiteDataStore.default()` so cookies and `localStorage` (including Colorful's Ricoh GR IV slot backup history) persist across launches and Cozy Commons subdomains.
- **Native Google sign-in (`ASWebAuthenticationSession`)** — hosted Cozy Apps (`*.cozycommons.dev`) automatically rewrite `/_commons/login` to `client=cozy-ios`, present the system sign-in sheet for `apps.cozycommons.dev/_commons/authorize`, and redeem the 60-second single-use `cozycommons-signin://complete?code=...` ticket back inside `WKWebView` with its `HttpOnly` `__Host-commons-login` cookie (matching `docs/apps/HOSTING.md`).
- **Native `window.confirm` / `alert` / `prompt` support** — wired via `WKUIDelegate` so Colorful's slot write/restore confirmations work natively.
- **Simulated Ricoh GR IV peripheral** — opt-in in-memory GATT simulator (`SimulatedGr4Peripheral`) implementing Colorful's exact Shooting Service (`9f00f387-...`), Control Service (`0f291746-...`), Custom 1–3 56-byte slots, 32-byte names, and White Balance byte for testing on iOS Simulator or without a physical camera.

## Project Structure

```
projects/ios/
├── Config/
│   ├── CozyCommons-Info.plist   # Permissions, cozycommons:// URL scheme, local networking
│   ├── CozyCommons.xcconfig     # Base settings with optional #include? "Local.xcconfig"
│   └── Local.xcconfig.example   # Template for local Apple Team ID / Bundle ID
├── CozyCommons.xcodeproj/       # Xcode project (CozyCommons + CozyCommonsTests)
├── CozyCommons/
│   ├── App/                     # @main SwiftUI entry point + launch-arg & deep-link handling
│   ├── Shell/                   # AppCatalog, ShellState, WebViewHost, ShellView
│   └── Bluetooth/               # BleOriginPolicy, BlePolyfillScript, SimulatedGr4Peripheral, BluetoothBridge
└── CozyCommonsTests/            # XCTest suite
```

## Signing Setup (Device / TestFlight)

`DEVELOPMENT_TEAM` is intentionally empty in `project.pbxproj` because this repository is public. To sign for a physical iPhone or TestFlight:

```bash
cp projects/ios/Config/Local.xcconfig.example projects/ios/Config/Local.xcconfig
```

Then edit `projects/ios/Config/Local.xcconfig` (gitignored) with your Apple Team ID and optional bundle identifier:

```xcconfig
DEVELOPMENT_TEAM = YOUR_TEAM_ID
PRODUCT_BUNDLE_IDENTIFIER = dev.cozycommons.app
```

## Building & Running Tests on Simulator

```bash
xcodebuild test \
  -project projects/ios/CozyCommons.xcodeproj \
  -scheme CozyCommons \
  -destination 'platform=iOS Simulator,name=iPhone 16' \
  -derivedDataPath /tmp/cozy-ios-derived \
  CODE_SIGNING_ALLOWED=NO
```

## Launch Arguments (Local Dev & Simulator Testing)

- `--initial-url <url>` — opens the shell directly at a specific URL (for example `http://127.0.0.1:5173` or `https://colorful.cozycommons.dev`).
- `--sim-gr4` — enables the in-memory Simulated Ricoh GR IV peripheral (`GR_IV_SIM`) at launch so you can test Colorful's Connect → Read Snapshot → Unlock → Write → Readback Verify → Restore flow in iOS Simulator.

## Deep Links

The app registers the `cozycommons://` URL scheme:

- `cozycommons://colorful` (or any app slug in `AppCatalog`)
- `cozycommons://open?url=https://colorful.cozycommons.dev`

## Native Bridge API (`window.cozyNative`)

On allowed Cozy Commons origins, the shell also exposes:

```js
window.cozyNative = {
  version: 1,
  platform: 'ios',
  capabilities: ['bluetooth', 'haptics'],
  haptic(style) // 'light' | 'medium' | 'heavy' | 'selection' | 'success' | 'warning' | 'error'
}
```
