import SwiftUI

struct LaunchOptions {
    let initialURL: URL
    let enableSimulatedGr4: Bool

    static func parse(arguments: [String] = ProcessInfo.processInfo.arguments) -> LaunchOptions {
        var initialURL = AppCatalog.home.url
        var enableSimGr4 = false

        var index = 0
        while index < arguments.count {
            let arg = arguments[index]
            if arg == "--sim-gr4" {
                enableSimGr4 = true
            } else if arg == "--initial-url", index + 1 < arguments.count {
                if let parsed = URL(string: arguments[index + 1]),
                   let scheme = parsed.scheme?.lowercased(),
                   scheme == "http" || scheme == "https" {
                    initialURL = parsed
                }
                index += 1
            } else if arg.hasPrefix("--initial-url=") {
                let raw = String(arg.dropFirst("--initial-url=".count))
                if let parsed = URL(string: raw),
                   let scheme = parsed.scheme?.lowercased(),
                   scheme == "http" || scheme == "https" {
                    initialURL = parsed
                }
            }
            index += 1
        }

        return LaunchOptions(initialURL: initialURL, enableSimulatedGr4: enableSimGr4)
    }
}

@main
struct CozyCommonsApp: App {
    @StateObject private var shellState: ShellState

    init() {
        let options = LaunchOptions.parse()
        _shellState = StateObject(
            wrappedValue: ShellState(
                initialURL: options.initialURL,
                enableSimulatedGr4: options.enableSimulatedGr4
            )
        )
    }

    var body: some Scene {
        WindowGroup {
            ShellView(state: shellState)
                .onOpenURL { url in
                    shellState.handleDeepLink(url)
                }
        }
    }
}
