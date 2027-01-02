import AuthenticationServices
import Foundation
import UIKit

/// Pure URL validation and routing policy for Cozy Commons' native iOS sign-in flow.
///
/// Hosted Cozy Apps (`*.cozycommons.dev`) use `ASWebAuthenticationSession` with the
/// server-side `hosted_auth.py` PKCE + host-bound ticket handoff:
///   1. `WKWebView` loads `https://<app>.cozycommons.dev/_commons/login?client=cozy-ios`
///      and stores the `HttpOnly` `__Host-commons-login` state cookie.
///   2. The server redirects to `https://apps.cozycommons.dev/_commons/authorize?...&client=cozy-ios`.
///   3. The shell cancels the `WKWebView` navigation and opens that authorize URL in
///      `ASWebAuthenticationSession` (callback scheme `cozycommons-signin`).
///   4. After Google OAuth in the system sheet, the portal redirects to
///      `cozycommons-signin://complete?code=<single-use-ticket>`.
///   5. The shell navigates `WKWebView` to `https://<app>.cozycommons.dev/_commons/complete?code=<ticket>`,
///      which verifies the ticket against `WKWebView`'s `__Host-commons-login` cookie and sets
///      `__Host-commons-session`.
enum NativeAuthPolicy {
    static let clientName = "cozy-ios"
    static let callbackScheme = "cozycommons-signin"
    static let portalHost = "apps.cozycommons.dev"
    static let rootDomain = "cozycommons.dev"
    private static let reservedSubdomains: Set<String> = ["apps", "api", "www"]

    /// Returns true strictly for registered-style Cozy App hosts (`<label>.cozycommons.dev`)
    /// with a single valid DNS label, excluding the root domain and platform hosts (`apps`, `api`, `www`).
    static func isHostedAppHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        let suffix = "." + rootDomain
        guard lower.hasSuffix(suffix) else { return false }
        let label = String(lower.dropLast(suffix.count))
        guard !label.isEmpty, label.count <= 63, !label.contains(".") else { return false }
        guard !reservedSubdomains.contains(label) else { return false }
        guard label.first != "-", label.last != "-" else { return false }
        return label.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 97 && scalar.value <= 122) || // a-z
            (scalar.value >= 48 && scalar.value <= 57) ||  // 0-9
            scalar.value == 45                             // -
        }
    }

    /// Returns the normalized app host if `url` is `https://<app>.cozycommons.dev/_commons/login`.
    static func hostedAppLoginHost(for url: URL) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.port == nil || components.port == 443,
              let host = components.host?.lowercased(),
              isHostedAppHost(host),
              components.path == "/_commons/login" else {
            return nil
        }
        return host
    }

    /// Rewrites `https://<app>.cozycommons.dev/_commons/login` to include `client=cozy-ios`
    /// unless a single `client=cozy-ios` query item is already present.
    static func rewriteAppLoginURLIfNeeded(_ url: URL) -> URL? {
        guard hostedAppLoginHost(for: url) != nil,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: true) else {
            return nil
        }
        let existingItems = components.queryItems ?? []
        let clientItems = existingItems.filter { $0.name == "client" }
        if clientItems.count == 1 && clientItems[0].value == clientName {
            return nil
        }
        var updated = existingItems.filter { $0.name != "client" }
        updated.append(URLQueryItem(name: "client", value: clientName))
        components.queryItems = updated
        return components.url
    }

    /// Validates a redirect to `https://apps.cozycommons.dev/_commons/authorize?...&client=cozy-ios`
    /// and verifies `target` matches the exact hosted app host that initiated `/_commons/login`.
    static func extractPortalAuthorizeTarget(_ url: URL, expectedAppHost: String?) -> String? {
        guard let expected = expectedAppHost?.lowercased(),
              isHostedAppHost(expected),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.scheme?.lowercased() == "https",
              components.user == nil,
              components.password == nil,
              components.port == nil || components.port == 443,
              components.host?.lowercased() == portalHost,
              components.path == "/_commons/authorize" else {
            return nil
        }

        let items = components.queryItems ?? []
        let clients = items.filter { $0.name == "client" }
        let targets = items.filter { $0.name == "target" }
        let states = items.filter { $0.name == "state" }

        guard clients.count == 1, clients[0].value == clientName,
              targets.count == 1, let target = targets[0].value?.lowercased(),
              isHostedAppHost(target),
              target == expected,
              states.count == 1, let state = states[0].value, !state.isEmpty else {
            return nil
        }

        return target
    }

    /// Validates `cozycommons-signin://complete?code=<ticket>` and builds
    /// `https://<expectedAppHost>/_commons/complete?code=<ticket>`.
    static func buildCompleteURL(callbackURL: URL, expectedAppHost: String) -> URL? {
        let normalizedHost = expectedAppHost.lowercased()
        guard isHostedAppHost(normalizedHost),
              let components = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == callbackScheme,
              components.host?.lowercased() == "complete",
              components.user == nil,
              components.password == nil,
              components.path.isEmpty || components.path == "/" else {
            return nil
        }

        let codes = (components.queryItems ?? []).filter { $0.name == "code" }
        guard codes.count == 1, let code = codes[0].value, isValidTicketCode(code) else {
            return nil
        }

        var complete = URLComponents()
        complete.scheme = "https"
        complete.host = normalizedHost
        complete.path = "/_commons/complete"
        complete.queryItems = [URLQueryItem(name: "code", value: code)]
        return complete.url
    }

    /// Detects Google OAuth navigations inside `WKWebView` that Google will block with
    /// `Error 403: disallowed_useragent` (e.g. main `cozycommons.dev` implicit OAuth).
    static func isBlockedEmbeddedGoogleOAuthURL(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.scheme?.lowercased() == "https",
              components.host?.lowercased() == "accounts.google.com" else {
            return false
        }
        let path = components.path.lowercased()
        return path.hasPrefix("/o/oauth2/") || path.hasPrefix("/signin/oauth") || path.hasPrefix("/v3/signin")
    }

    private static func isValidTicketCode(_ code: String) -> Bool {
        guard !code.isEmpty, code.count <= 128 else { return false }
        return code.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 65 && scalar.value <= 90) ||  // A-Z
            (scalar.value >= 97 && scalar.value <= 122) || // a-z
            (scalar.value >= 48 && scalar.value <= 57) ||  // 0-9
            scalar.value == 45 ||                          // -
            scalar.value == 95                             // _
        }
    }
}

enum NativeAuthOutcome: Equatable {
    case completed(URL)
    case cancelled
    case failed(String)
}

/// Manages `ASWebAuthenticationSession` lifecycles with monotonic epoch cancellation so
/// stale or cancelled auth sheets can never steer a newer sign-in or torn-down `WKWebView`.
@MainActor
final class NativeAuthCoordinator: NSObject, ASWebAuthenticationPresentationContextProviding {
    typealias SessionCanceller = @MainActor () -> Void
    typealias SessionStarter = @MainActor (
        _ url: URL,
        _ callbackScheme: String,
        _ completion: @escaping @MainActor (URL?, Error?) -> Void
    ) -> SessionCanceller?

    private var activeCanceller: SessionCanceller?
    private var sessionEpoch: UInt64 = 0
    private weak var anchorWindow: UIWindow?
    private let sessionStarter: SessionStarter?

    init(sessionStarter: SessionStarter? = nil) {
        self.sessionStarter = sessionStarter
        super.init()
    }

    func startSignIn(
        authorizeURL: URL,
        expectedAppHost: String,
        anchorWindow: UIWindow?,
        completion: @escaping @MainActor (NativeAuthOutcome) -> Void
    ) {
        cancelAll()
        sessionEpoch &+= 1
        let epoch = sessionEpoch
        self.anchorWindow = anchorWindow

        let handleResult: @MainActor (URL?, Error?) -> Void = { [weak self] callbackURL, error in
            guard let self, self.sessionEpoch == epoch else { return }
            self.activeCanceller = nil

            if let error {
                let nsError = error as NSError
                if nsError.domain == ASWebAuthenticationSessionErrorDomain &&
                    nsError.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
                    completion(.cancelled)
                } else {
                    completion(.failed("Sign-in did not complete: \(error.localizedDescription)"))
                }
                return
            }

            guard let callbackURL,
                  let completeURL = NativeAuthPolicy.buildCompleteURL(
                    callbackURL: callbackURL,
                    expectedAppHost: expectedAppHost
                  ) else {
                completion(.failed("Sign-in returned an invalid callback. Please try again."))
                return
            }

            completion(.completed(completeURL))
        }

        if let sessionStarter {
            if let canceller = sessionStarter(authorizeURL, NativeAuthPolicy.callbackScheme, handleResult) {
                if self.sessionEpoch == epoch {
                    self.activeCanceller = canceller
                } else {
                    canceller()
                }
            } else if self.sessionEpoch == epoch {
                completion(.failed("Unable to start the sign-in sheet."))
            }
            return
        }

        let session = ASWebAuthenticationSession(
            url: authorizeURL,
            callbackURLScheme: NativeAuthPolicy.callbackScheme
        ) { callbackURL, error in
            Task { @MainActor in
                handleResult(callbackURL, error)
            }
        }
        session.presentationContextProvider = self
        session.prefersEphemeralWebBrowserSession = false

        if session.start() {
            activeCanceller = { [weak session] in
                session?.cancel()
            }
        } else {
            completion(.failed("Unable to present the system sign-in sheet."))
        }
    }

    func cancelAll() {
        sessionEpoch &+= 1
        let canceller = activeCanceller
        activeCanceller = nil
        canceller?()
    }

    // MARK: - ASWebAuthenticationPresentationContextProviding

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        if let anchorWindow {
            return anchorWindow
        }
        if let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive }),
           let keyWindow = scene.windows.first(where: \.isKeyWindow) ?? scene.windows.first {
            return keyWindow
        }
        return ASPresentationAnchor()
    }
}
