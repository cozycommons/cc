import SwiftUI
import UIKit
import WebKit

/// Breaks the strong reference cycle between `WKUserContentController` and `WKScriptMessageHandler`.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

struct WebViewHost: UIViewRepresentable {
    @ObservedObject var state: ShellState

    func makeCoordinator() -> Coordinator {
        Coordinator(state: state)
    }

    func makeUIView(context: Context) -> WKWebView {
        let contentController = WKUserContentController()
        contentController.addUserScript(BlePolyfillScript.makeUserScript())

        let weakHandler = WeakScriptMessageHandler(context.coordinator)
        contentController.add(weakHandler, name: BlePolyfillScript.bleHandlerName)
        contentController.add(weakHandler, name: BlePolyfillScript.nativeHandlerName)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.userContentController = contentController
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.applicationNameForUserAgent = "CozyCommons/1.0"

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = true
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.scrollView.backgroundColor = .systemBackground
        webView.scrollView.keyboardDismissMode = .interactive

        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }

        let refreshControl = UIRefreshControl()
        refreshControl.addTarget(
            context.coordinator,
            action: #selector(Coordinator.handlePullToRefresh(_:)),
            for: .valueChanged
        )
        webView.scrollView.refreshControl = refreshControl

        context.coordinator.attach(to: webView)
        state.bluetoothBridge.webView = webView

        context.coordinator.execute(command: state.pendingCommand, on: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        state.bluetoothBridge.webView = webView
        context.coordinator.execute(command: state.pendingCommand, on: webView)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.bleHandlerName)
        webView.configuration.userContentController.removeScriptMessageHandler(forName: BlePolyfillScript.nativeHandlerName)
        coordinator.detach()
    }

    // MARK: - Coordinator

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        private let state: ShellState
        private weak var webView: WKWebView?
        private var lastExecutedCommand: ShellWebCommand?
        private var observations: [NSKeyValueObservation] = []

        init(state: ShellState) {
            self.state = state
        }

        func attach(to webView: WKWebView) {
            self.webView = webView
            observations = [
                webView.observe(\.estimatedProgress, options: [.new]) { [weak self] view, _ in
                    let progress = view.estimatedProgress
                    Task { @MainActor in
                        self?.state.estimatedProgress = progress
                    }
                },
                webView.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                    let loading = view.isLoading
                    Task { @MainActor in
                        self?.state.isLoading = loading
                    }
                },
                webView.observe(\.canGoBack, options: [.new]) { [weak self] view, _ in
                    let value = view.canGoBack
                    Task { @MainActor in
                        self?.state.canGoBack = value
                    }
                },
                webView.observe(\.canGoForward, options: [.new]) { [weak self] view, _ in
                    let value = view.canGoForward
                    Task { @MainActor in
                        self?.state.canGoForward = value
                    }
                },
                webView.observe(\.url, options: [.new]) { [weak self] view, _ in
                    guard let url = view.url else { return }
                    Task { @MainActor in
                        self?.state.currentURL = url
                        if AppCatalog.match(url: url)?.id == AppCatalog.colorful.id {
                            self?.state.selectedTab = .colorful
                        } else if AppCatalog.match(url: url)?.id == AppCatalog.home.id {
                            self?.state.selectedTab = .home
                        }
                    }
                },
                webView.observe(\.title, options: [.new]) { [weak self] view, _ in
                    let title = view.title ?? ""
                    Task { @MainActor in
                        self?.state.pageTitle = title
                    }
                },
            ]
        }

        func detach() {
            observations.removeAll()
            webView = nil
        }

        func execute(command: ShellWebCommand, on webView: WKWebView) {
            guard lastExecutedCommand != command else { return }
            lastExecutedCommand = command

            switch command {
            case .load(let url, _):
                webView.load(URLRequest(url: url))
            case .goBack:
                if webView.canGoBack {
                    webView.goBack()
                }
            case .goForward:
                if webView.canGoForward {
                    webView.goForward()
                }
            case .reload:
                webView.reload()
            case .stopLoading:
                webView.stopLoading()
            }
        }

        @objc func handlePullToRefresh(_ sender: UIRefreshControl) {
            webView?.reload()
        }

        // MARK: - WKScriptMessageHandler

        nonisolated func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            Task { @MainActor in
                switch message.name {
                case BlePolyfillScript.bleHandlerName:
                    self.state.bluetoothBridge.handleScriptMessage(message)
                case BlePolyfillScript.nativeHandlerName:
                    self.handleNativeMessage(message)
                default:
                    break
                }
            }
        }

        private func handleNativeMessage(_ message: WKScriptMessage) {
            guard BleOriginPolicy.isAllowed(securityOrigin: message.frameInfo.securityOrigin) else { return }
            guard let body = message.body as? [String: Any],
                  let action = body["action"] as? String else {
                return
            }

            if action == "haptic" {
                let style = (body["style"] as? String ?? "light").lowercased()
                triggerHaptic(style: style)
            }
        }

        private func triggerHaptic(style: String) {
            switch style {
            case "light":
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            case "medium":
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            case "heavy":
                UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
            case "soft":
                UIImpactFeedbackGenerator(style: .soft).impactOccurred()
            case "rigid":
                UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
            case "selection":
                UISelectionFeedbackGenerator().selectionChanged()
            case "success":
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning":
                UINotificationFeedbackGenerator().notificationOccurred(.warning)
            case "error":
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            default:
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        }

        // MARK: - WKNavigationDelegate

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            state.lastError = nil
            state.bluetoothBridge.handlePageNavigationReset()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            webView.scrollView.refreshControl?.endRefreshing()
            state.lastError = nil
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
            recordNavigationError(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
            recordNavigationError(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            state.lastError = "The page process was interrupted. Tap Retry to reload."
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }

            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "http" || scheme == "https" || scheme == "about" || scheme == "blob" || scheme == "data" {
                if navigationAction.targetFrame == nil {
                    webView.load(navigationAction.request)
                    decisionHandler(.cancel)
                    return
                }
                decisionHandler(.allow)
                return
            }

            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            decisionHandler(.cancel)
        }

        private func recordNavigationError(_ error: Error) {
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
                return
            }
            if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
                return
            }
            state.lastError = error.localizedDescription
        }

        // MARK: - WKUIDelegate (Alert / Confirm / Prompt + target=_blank)

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
                webView.load(URLRequest(url: url))
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            guard let presenter = topViewController(from: webView) else {
                completionHandler()
                return
            }
            let alert = UIAlertController(title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            presenter.present(alert, animated: true)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            guard let presenter = topViewController(from: webView) else {
                completionHandler(false)
                return
            }
            let alert = UIAlertController(title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "Confirm", style: .default) { _ in completionHandler(true) })
            presenter.present(alert, animated: true)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (String?) -> Void
        ) {
            guard let presenter = topViewController(from: webView) else {
                completionHandler(nil)
                return
            }
            let alert = UIAlertController(title: frame.securityOrigin.host, message: prompt, preferredStyle: .alert)
            alert.addTextField { field in
                field.text = defaultText
            }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            presenter.present(alert, animated: true)
        }

        private func topViewController(from view: UIView) -> UIViewController? {
            var root = view.window?.rootViewController
            while let presented = root?.presentedViewController {
                root = presented
            }
            return root
        }
    }
}
