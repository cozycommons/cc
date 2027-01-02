import SwiftUI

struct ShellView: View {
    @ObservedObject var state: ShellState
    @ObservedObject private var bluetooth: BluetoothBridge
    @Environment(\.openURL) private var openURL

    init(state: ShellState) {
        self.state = state
        self._bluetooth = ObservedObject(wrappedValue: state.bluetoothBridge)
    }

    var body: some View {
        VStack(spacing: 0) {
            topToolbar
            progressBar

            ZStack(alignment: .top) {
                WebViewHost(state: state)
                    .ignoresSafeArea(.container, edges: [])

                if let errorMessage = state.lastError {
                    errorBanner(message: errorMessage)
                        .padding(.horizontal, 12)
                        .padding(.top, 10)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }

            Divider()
            bottomTabBar
        }
        .background(Color(.systemBackground))
        .sheet(isPresented: $state.isAppsSheetPresented) {
            AppsCatalogSheet(
                currentURL: state.currentURL,
                onSelect: { app in
                    state.isAppsSheetPresented = false
                    state.open(app: app)
                }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $state.isBluetoothSheetPresented) {
            BluetoothStatusSheet(
                bluetooth: bluetooth,
                onOpenColorful: {
                    state.isBluetoothSheetPresented = false
                    state.open(app: AppCatalog.colorful)
                }
            )
            .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $bluetooth.isPickerPresented, onDismiss: {
            bluetooth.cancelDevicePicker()
        }) {
            BluetoothDevicePickerSheet(bluetooth: bluetooth)
                .presentationDetents([.medium, .large])
        }
    }

    // MARK: - Compact Top Toolbar

    private var topToolbar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 2) {
                Button {
                    state.goBack()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 15, weight: .semibold))
                        .frame(width: 30, height: 32)
                }
                .disabled(!state.canGoBack)
                .accessibilityLabel("Back")

                Button {
                    state.goForward()
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 15, weight: .semibold))
                        .frame(width: 30, height: 32)
                }
                .disabled(!state.canGoForward)
                .accessibilityLabel("Forward")
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(state.displayTitle)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                Text(state.displayHost)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                state.isBluetoothSheetPresented = true
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(bleStatusDotColor)
                        .frame(width: 7, height: 7)
                    Text(bluetooth.bluetoothStatusLabel)
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(Color(.secondarySystemBackground))
                .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Bluetooth status: \(bluetooth.bluetoothStatusLabel)")

            Button {
                state.reloadOrStop()
            } label: {
                Image(systemName: state.isLoading ? "xmark" : "arrow.clockwise")
                    .font(.system(size: 14, weight: .semibold))
                    .frame(width: 30, height: 32)
            }
            .accessibilityLabel(state.isLoading ? "Stop loading" : "Reload")

            Button {
                openURL(state.currentURL)
            } label: {
                Image(systemName: "safari")
                    .font(.system(size: 15, weight: .medium))
                    .frame(width: 30, height: 32)
            }
            .accessibilityLabel("Open in Safari")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.bar)
    }

    private var bleStatusDotColor: Color {
        if bluetooth.connectedDevice != nil {
            return .green
        }
        if bluetooth.isSimulatedGr4Enabled {
            return .orange
        }
        switch bluetooth.centralState {
        case .poweredOn:
            return .blue
        case .poweredOff, .unauthorized:
            return .red
        default:
            return .secondary
        }
    }

    @ViewBuilder
    private var progressBar: some View {
        if state.isSigningIn {
            ProgressView()
                .progressViewStyle(.linear)
                .tint(.accentColor)
                .frame(height: 2)
        } else if state.isLoading && state.estimatedProgress < 1.0 {
            ProgressView(value: max(0.08, state.estimatedProgress))
                .progressViewStyle(.linear)
                .tint(.accentColor)
                .frame(height: 2)
        } else {
            Divider()
        }
    }

    private func errorBanner(message: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "wifi.exclamationmark")
                .foregroundStyle(.orange)
            Text(message)
                .font(.caption)
                .foregroundStyle(.primary)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button("Retry") {
                state.retryLastURL()
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.borderedProminent)
            .controlSize(.mini)
        }
        .padding(10)
        .background(.ultraThinMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
    }

    // MARK: - Native Bottom Tab Bar

    private var bottomTabBar: some View {
        HStack(spacing: 0) {
            tabButton(
                title: "Home",
                systemImage: "house.fill",
                isSelected: state.selectedTab == .home
            ) {
                state.open(app: AppCatalog.home)
            }

            tabButton(
                title: "Colorful",
                systemImage: "camera.filters",
                isSelected: state.selectedTab == .colorful
            ) {
                state.open(app: AppCatalog.colorful)
            }

            tabButton(
                title: "Apps",
                systemImage: "square.grid.2x2",
                isSelected: state.isAppsSheetPresented
            ) {
                state.isAppsSheetPresented = true
            }

            tabButton(
                title: bluetooth.connectedDevice != nil ? "GR IV" : "Bluetooth",
                systemImage: "dot.radiowaves.left.and.right",
                isSelected: state.isBluetoothSheetPresented || bluetooth.connectedDevice != nil,
                badgeColor: bluetooth.connectedDevice != nil ? .green : (bluetooth.isSimulatedGr4Enabled ? .orange : nil)
            ) {
                state.isBluetoothSheetPresented = true
            }
        }
        .padding(.top, 6)
        .padding(.bottom, 4)
        .background(.bar)
    }

    private func tabButton(
        title: String,
        systemImage: String,
        isSelected: Bool,
        badgeColor: Color? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: systemImage)
                        .font(.system(size: 18, weight: isSelected ? .semibold : .regular))
                    if let badgeColor {
                        Circle()
                            .fill(badgeColor)
                            .frame(width: 7, height: 7)
                            .offset(x: 6, y: -2)
                    }
                }
                Text(title)
                    .font(.caption2.weight(isSelected ? .semibold : .regular))
            }
            .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Apps Catalog Sheet

private struct AppsCatalogSheet: View {
    let currentURL: URL
    let onSelect: (CozyApp) -> Void
    @State private var query: String = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(CozyApp.Category.allCases) { category in
                    let apps = filteredApps(in: category)
                    if !apps.isEmpty {
                        Section(category.rawValue) {
                            ForEach(apps) { app in
                                Button {
                                    onSelect(app)
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: app.systemImage)
                                            .font(.title3)
                                            .foregroundStyle(Color.accentColor)
                                            .frame(width: 30)

                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                Text(app.name)
                                                    .font(.body.weight(.medium))
                                                    .foregroundStyle(.primary)
                                                if app.usesBluetooth {
                                                    Text("BLE")
                                                        .font(.caption2.weight(.bold))
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 2)
                                                        .background(Color.blue.opacity(0.14))
                                                        .foregroundStyle(.blue)
                                                        .clipShape(Capsule())
                                                }
                                            }
                                            Text(app.subtitle)
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(2)
                                        }

                                        Spacer()

                                        if AppCatalog.match(url: currentURL)?.id == app.id {
                                            Image(systemName: "checkmark")
                                                .font(.caption.weight(.bold))
                                                .foregroundStyle(Color.accentColor)
                                        }
                                    }
                                    .padding(.vertical, 2)
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $query, prompt: "Filter Cozy Commons apps")
            .navigationTitle("Cozy Commons")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func filteredApps(in category: CozyApp.Category) -> [CozyApp] {
        let apps = AppCatalog.apps(in: category)
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return apps }
        return apps.filter {
            $0.name.lowercased().contains(needle) || $0.subtitle.lowercased().contains(needle)
        }
    }
}

// MARK: - Native Bluetooth Status & Simulated GR IV Sheet

private struct BluetoothStatusSheet: View {
    @ObservedObject var bluetooth: BluetoothBridge
    let onOpenColorful: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Bluetooth Bridge") {
                    LabeledContent("Adapter State", value: bluetooth.centralStateDescription)
                    LabeledContent("Permission", value: bluetooth.authorizationSummary)
                    LabeledContent("Bridge Scope", value: "cozycommons.dev + localhost")

                    if let connected = bluetooth.connectedDevice {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(connected.name)
                                    .font(.headline)
                                Text(connected.isSimulated ? "Connected (Simulated GR IV)" : "Connected via CoreBluetooth")
                                    .font(.caption)
                                    .foregroundStyle(.green)
                            }
                            Spacer()
                            Button("Disconnect", role: .destructive) {
                                bluetooth.disconnectActiveDeviceFromNativeUI()
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    } else {
                        Button {
                            onOpenColorful()
                        } label: {
                            Label("Open Colorful to Connect GR IV", systemImage: "camera.filters")
                        }
                    }
                }

                Section {
                    Toggle(isOn: $bluetooth.isSimulatedGr4Enabled) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Simulated Ricoh GR IV")
                            Text("In-memory GATT camera (GR_IV_SIM) for Simulator & offline testing.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    if bluetooth.isSimulatedGr4Enabled {
                        let _ = bluetooth.simulatedRevision
                        ForEach(bluetooth.simulatedGr4.slotSummaries()) { slot in
                            LabeledContent("Custom \(slot.slot)") {
                                Text("\(slot.name) · \(slot.lookName)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        LabeledContent("Global White Balance", value: bluetooth.simulatedGr4.whiteBalanceLabel)
                        if let client = bluetooth.simulatedGr4.registeredClientName {
                            LabeledContent("Registered Client", value: client)
                        }
                        Button("Reset Simulated Slots") {
                            bluetooth.resetSimulatedCamera()
                        }
                    }
                } header: {
                    Text("Testing & Simulator")
                } footer: {
                    if bluetooth.isBluetoothHardwareUnsupported {
                        Text("iOS Simulator has no Bluetooth LE radio. Enable Simulated Ricoh GR IV to exercise Colorful's full Connect, Read, Write, and Verify flow.")
                    } else {
                        Text("Keep disabled when connecting to a real Ricoh GR IV over CoreBluetooth.")
                    }
                }

                if !bluetooth.activityLog.isEmpty {
                    Section("Recent Bridge Activity") {
                        ForEach(bluetooth.activityLog.prefix(12)) { entry in
                            HStack(alignment: .top, spacing: 8) {
                                Text(entry.timestamp, format: .dateTime.hour().minute().second())
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                Text(entry.message)
                                    .font(.caption)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Web Bluetooth Bridge")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

// MARK: - Native requestDevice() Chooser Sheet

private struct BluetoothDevicePickerSheet: View {
    @ObservedObject var bluetooth: BluetoothBridge

    var body: some View {
        NavigationStack {
            List {
                if bluetooth.isBluetoothHardwareUnsupported && !bluetooth.isSimulatedGr4Enabled {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Label("Bluetooth LE unavailable in Simulator", systemImage: "antenna.radiowaves.left.and.right.slash")
                                .font(.headline)
                            Text("Enable the in-memory Simulated Ricoh GR IV (GR_IV_SIM) to test Colorful's GATT read/write/verify flow right here.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Button("Enable Simulated GR IV") {
                                bluetooth.isSimulatedGr4Enabled = true
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section {
                    if bluetooth.discoveredDevices.isEmpty {
                        HStack(spacing: 12) {
                            if bluetooth.isScanning {
                                ProgressView()
                            } else {
                                Image(systemName: "magnifyingglass")
                                    .foregroundStyle(.secondary)
                            }
                            Text(bluetooth.isScanning ? "Searching for nearby Bluetooth cameras…" : "No matching devices yet.")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 8)
                    } else {
                        ForEach(bluetooth.discoveredDevices) { device in
                            Button {
                                bluetooth.selectDevice(device)
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: device.isSimulated ? "camera.badge.ellipsis" : "camera.fill")
                                        .font(.title3)
                                        .foregroundStyle(device.isSimulated ? .orange : .blue)
                                        .frame(width: 28)

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(device.name)
                                                .font(.body.weight(.semibold))
                                                .foregroundStyle(.primary)
                                            if device.isSimulated {
                                                Text("Simulated")
                                                    .font(.caption2.weight(.semibold))
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(Color.orange.opacity(0.16))
                                                    .foregroundStyle(.orange)
                                                    .clipShape(Capsule())
                                            }
                                        }
                                        Text(device.id)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }

                                    Spacer()

                                    Text("\(device.rssi) dBm")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                .padding(.vertical, 4)
                            }
                        }
                    }
                } header: {
                    HStack {
                        Text("Select a Bluetooth Device")
                        Spacer()
                        if bluetooth.isScanning {
                            ProgressView()
                                .controlSize(.mini)
                        }
                    }
                }
            }
            .navigationTitle("Pair Bluetooth Device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") {
                        bluetooth.cancelDevicePicker()
                    }
                }
            }
        }
    }
}
