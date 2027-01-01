import Foundation

struct CozyApp: Identifiable, Hashable {
    enum Category: String, CaseIterable, Identifiable {
        case featured = "Featured"
        case homeAndTools = "Home & Tools"
        case cityAndTrips = "City & Trips"
        case play = "Play"

        var id: String { rawValue }
    }

    let id: String
    let name: String
    let subtitle: String
    let url: URL
    let systemImage: String
    let category: Category
    let usesBluetooth: Bool

    init(
        id: String,
        name: String,
        subtitle: String,
        urlString: String,
        systemImage: String,
        category: Category,
        usesBluetooth: Bool = false
    ) {
        self.id = id
        self.name = name
        self.subtitle = subtitle
        self.url = URL(string: urlString)!
        self.systemImage = systemImage
        self.category = category
        self.usesBluetooth = usesBluetooth
    }
}

enum AppCatalog {
    static let home = CozyApp(
        id: "home",
        name: "Cozy Commons",
        subtitle: "Your personal apps and shared home base.",
        urlString: "https://cozycommons.dev",
        systemImage: "house.fill",
        category: .featured
    )

    static let colorful = CozyApp(
        id: "colorful",
        name: "Colorful",
        subtitle: "Film recipes, LUT studio, and Ricoh GR IV BLE upload.",
        urlString: "https://colorful.cozycommons.dev",
        systemImage: "camera.filters",
        category: .featured,
        usesBluetooth: true
    )

    static let all: [CozyApp] = [
        home,
        colorful,
        CozyApp(
            id: "workout",
            name: "Workout",
            subtitle: "Lifting, runs, and exercise history.",
            urlString: "https://workout.cozycommons.dev",
            systemImage: "figure.strengthtraining.traditional",
            category: .homeAndTools
        ),
        CozyApp(
            id: "chefs",
            name: "Chefs",
            subtitle: "Sous vide, roasts, frozen steaks, and whole fish.",
            urlString: "https://chefs.cozycommons.dev",
            systemImage: "flame.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "sprout",
            name: "Sprout",
            subtitle: "Cantonese and Mandarin listening practice.",
            urlString: "https://sprout.cozycommons.dev",
            systemImage: "leaf.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "smart-home",
            name: "Smart Home",
            subtitle: "Your apartment at a glance.",
            urlString: "https://smart-home.cozycommons.dev",
            systemImage: "lightbulb.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "floor-planner",
            name: "Floor Planner",
            subtitle: "Measured room plans you can share.",
            urlString: "https://cozycommons.dev/floor-planner",
            systemImage: "ruler.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "fridge",
            name: "Fridge",
            subtitle: "Encrypted file storage in Google Drive.",
            urlString: "https://cozycommons.dev/fridge",
            systemImage: "tray.full.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "chat",
            name: "Chat",
            subtitle: "Cozy Commons channels and notes.",
            urlString: "https://cozycommons.dev/chat",
            systemImage: "bubble.left.and.bubble.right.fill",
            category: .homeAndTools
        ),
        CozyApp(
            id: "ping",
            name: "Ping",
            subtitle: "Live counter and Cozy App check.",
            urlString: "https://ping.cozycommons.dev",
            systemImage: "dot.radiowaves.left.and.right",
            category: .homeAndTools
        ),
        CozyApp(
            id: "vital",
            name: "VITAL",
            subtitle: "Live Brooklyn gym occupancy.",
            urlString: "https://vital.cozycommons.dev",
            systemImage: "figure.climbing",
            category: .cityAndTrips
        ),
        CozyApp(
            id: "bikes",
            name: "Bikes",
            subtitle: "Live Citi Bike availability and wait times.",
            urlString: "https://cozycommons.dev/bikes",
            systemImage: "bicycle",
            category: .cityAndTrips
        ),
        CozyApp(
            id: "trips",
            name: "Trips",
            subtitle: "Shared trip expenses and balances.",
            urlString: "https://cozycommons.dev/trips",
            systemImage: "airplane",
            category: .cityAndTrips
        ),
        CozyApp(
            id: "dice",
            name: "Dice",
            subtitle: "Beer die records and stats.",
            urlString: "https://cozycommons.dev/dice",
            systemImage: "die.face.5.fill",
            category: .play
        ),
    ]

    static func apps(in category: CozyApp.Category) -> [CozyApp] {
        all.filter { $0.category == category }
    }

    static func app(withId id: String) -> CozyApp? {
        all.first { $0.id.caseInsensitiveCompare(id) == .orderedSame }
    }

    /// Matches a live WebView URL back to a known Cozy Commons app for toolbar labeling.
    static func match(url: URL) -> CozyApp? {
        guard let host = url.host?.lowercased() else { return nil }
        let path = url.path.lowercased()

        // Check subdomain apps first (more specific than root host).
        if let subdomainMatch = all.first(where: {
            $0.url.host?.lowercased() == host && $0.url.host?.lowercased() != "cozycommons.dev"
        }) {
            return subdomainMatch
        }

        // Check path-based apps on cozycommons.dev.
        if host == "cozycommons.dev" {
            if let pathMatch = all.first(where: {
                $0.url.host?.lowercased() == "cozycommons.dev"
                    && !$0.url.path.isEmpty
                    && $0.url.path != "/"
                    && (path == $0.url.path.lowercased() || path.hasPrefix($0.url.path.lowercased() + "/"))
            }) {
                return pathMatch
            }
            return home
        }

        return nil
    }
}
