import Foundation

enum ShellTab: Hashable {
    case home
    case colorful
}

enum ShellWebCommand: Equatable {
    case load(URL, UUID)
    case goBack(UUID)
    case goForward(UUID)
    case reload(UUID)
    case stopLoading(UUID)
}

@MainActor
final class ShellState: ObservableObject {
    @Published var selectedTab: ShellTab
    @Published var pendingCommand: ShellWebCommand
    @Published var currentURL: URL
    @Published var pageTitle: String
    @Published var isLoading: Bool = false
    @Published var isSigningIn: Bool = false
    @Published var estimatedProgress: Double = 0
    @Published var canGoBack: Bool = false
    @Published var canGoForward: Bool = false
    @Published var lastError: String?
    @Published var isAppsSheetPresented: Bool = false
    @Published var isBluetoothSheetPresented: Bool = false

    let bluetoothBridge: BluetoothBridge

    init(initialURL: URL = AppCatalog.home.url, enableSimulatedGr4: Bool = false) {
        self.currentURL = initialURL
        self.pageTitle = AppCatalog.match(url: initialURL)?.name ?? initialURL.host ?? "Cozy Commons"
        self.selectedTab = (AppCatalog.match(url: initialURL)?.id == AppCatalog.colorful.id) ? .colorful : .home
        self.pendingCommand = .load(initialURL, UUID())
        self.bluetoothBridge = BluetoothBridge(enableSimulatedGr4: enableSimulatedGr4)
    }

    var displayTitle: String {
        if let matched = AppCatalog.match(url: currentURL) {
            return matched.name
        }
        if !pageTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return pageTitle
        }
        return currentURL.host ?? "Cozy Commons"
    }

    var displayHost: String {
        if let host = currentURL.host {
            if let port = currentURL.port {
                return "\(host):\(port)"
            }
            return host
        }
        return currentURL.absoluteString
    }

    func open(app: CozyApp) {
        selectedTab = (app.id == AppCatalog.colorful.id) ? .colorful : .home
        navigate(to: app.url)
    }

    func navigate(to url: URL) {
        lastError = nil
        currentURL = url
        if AppCatalog.match(url: url)?.id == AppCatalog.colorful.id {
            selectedTab = .colorful
        } else if AppCatalog.match(url: url)?.id == AppCatalog.home.id {
            selectedTab = .home
        }
        pendingCommand = .load(url, UUID())
    }

    func goBack() {
        lastError = nil
        pendingCommand = .goBack(UUID())
    }

    func goForward() {
        lastError = nil
        pendingCommand = .goForward(UUID())
    }

    func reloadOrStop() {
        if isLoading {
            pendingCommand = .stopLoading(UUID())
        } else {
            lastError = nil
            pendingCommand = .reload(UUID())
        }
    }

    func retryLastURL() {
        lastError = nil
        pendingCommand = .load(currentURL, UUID())
    }

    /// Handles `cozycommons://` deep links.
    func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "cozycommons" else { return }

        if url.host?.lowercased() == "open",
           let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let rawTarget = components.queryItems?.first(where: { $0.name == "url" })?.value,
           let target = URL(string: rawTarget),
           let scheme = target.scheme?.lowercased(),
           scheme == "https" || scheme == "http" {
            navigate(to: target)
            return
        }

        if let slug = url.host, let app = AppCatalog.app(withId: slug) {
            open(app: app)
        }
    }
}
