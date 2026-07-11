import SwiftUI

struct GoogleHealthSettingsView: View {
    @State private var model: GoogleHealthConnectionModel
    @State private var showDisconnectConfirmation = false

    init(model: GoogleHealthConnectionModel? = nil) {
        if let model {
            _model = State(initialValue: model)
        } else {
            #if DEBUG
            let isUITesting = ProcessInfo.processInfo.arguments.contains("-bite-ui-testing")
            _model = State(initialValue: isUITesting ? .uiTestDisconnected() : .live())
            #else
            _model = State(initialValue: .live())
            #endif
        }
    }

    var body: some View {
        Form {
            Section {
                connectionContent
            } header: {
                Text("Connection")
            } footer: {
                Text("With your permission, Bite can import supported Google Health activity, heart, body, and sleep records. Bite does not sell this data or use it for advertising, and you can disconnect and delete imported data at any time.")
            }

            Section("Data access") {
                dataRow("Heart", detail: "Heart-rate samples plus daily resting heart rate and HRV when available", icon: "heart.text.square")
                dataRow("Activity", detail: "Source-attributed step intervals", icon: "figure.walk")
                dataRow("Body", detail: "Weight and body-fat measurements when available", icon: "scalemass")
                dataRow("Sleep", detail: "Sleep sessions and stages with their original civil date", icon: "bed.double")
            }

            if let connection = visibleConnection, !connection.grantedScopes.isEmpty {
                Section("Granted access") {
                    ForEach(connection.grantedScopes.sorted(), id: \.self) { scope in
                        Label(Self.readableScope(scope), systemImage: "checkmark.circle.fill")
                            .foregroundStyle(.primary, .biteRingRecovery)
                    }
                }
            }

            if case .connected = model.phase {
                pairedDevicesSection
            }

            Section("How it works") {
                Text("Fitbit first syncs through the Fitbit app to the connected Google account; this is not a live device stream. Bite imports supported steps, heart rate, daily resting heart rate and HRV, weight, body fat, and sleep records. It preserves source, civil dates, timestamps, revisions, and deletions so Apple and Google records are not blindly added together. Availability depends on what Fitbit and Google provide for your account and device.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Google Health")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            guard case .idle = model.phase else { return }
            await model.load()
        }
        .refreshable {
            await model.load()
        }
        .confirmationDialog(
            "Disconnect Google Health?",
            isPresented: $showDisconnectConfirmation,
            titleVisibility: .visible
        ) {
            Button("Disconnect and delete imported data", role: .destructive) {
                Task { await model.disconnectAndDeleteImportedData() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Bite will revoke its Google access and delete health observations imported from Google. Data in Google Health and Fitbit is not deleted.")
        }
    }

    @ViewBuilder
    private var pairedDevicesSection: some View {
        Section {
            switch model.devicesPhase {
            case .idle, .loading:
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading paired devices…").foregroundStyle(.secondary)
                }
                .accessibilityLabel("Loading paired Fitbit devices")
            case .unavailable(let message):
                VStack(alignment: .leading, spacing: 8) {
                    Text(message).font(.footnote).foregroundStyle(.secondary)
                    Button("Try again") { Task { await model.loadPairedDevices() } }
                        .frame(minHeight: 44)
                }
            case .loaded(let inventory):
                if inventory.devices.isEmpty {
                    Text("No paired Fitbit device was returned by Google for this account.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(inventory.devices) { device in
                        deviceRow(device, cacheStatus: inventory.status)
                    }
                }
            }
        } header: {
            Text("Paired devices")
        } footer: {
            Text("Device details come from Google. Bite never displays or stores a Bluetooth or Wi-Fi hardware address.")
        }
    }

    private func deviceRow(_ device: PairedHealthDevicesDTO.Device, cacheStatus: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "watch.analog")
                .foregroundStyle(.biteRed)
                .frame(width: 28, height: 28)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(device.productName ?? "Fitbit device").font(.headline)
                Text(deviceDetail(device, cacheStatus: cacheStatus))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let battery = device.batteryPercent {
                Text(battery, format: .number.precision(.fractionLength(0)))
                    .font(.subheadline.weight(.semibold))
                    .monospacedDigit()
                    .accessibilityLabel("Battery \(battery.formatted(.number.precision(.fractionLength(0)))) percent")
                Text("%").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func deviceDetail(_ device: PairedHealthDevicesDTO.Device, cacheStatus: String) -> String {
        var parts: [String] = []
        if device.deviceType != "unknown" { parts.append(device.deviceType.replacingOccurrences(of: "_", with: " ").capitalized) }
        if let date = device.lastSyncDate { parts.append("Synced \(date.formatted(.relative(presentation: .named)))") }
        if cacheStatus == "stale" { parts.append("Cached details") }
        return parts.isEmpty ? "Device details limited by Google" : parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var connectionContent: some View {
        switch model.phase {
        case .idle, .loading:
            statusRow(
                title: "Checking connection",
                detail: "Loading your current Google Health status…",
                systemImage: "arrow.triangle.2.circlepath",
                tint: .biteHydration,
                showsProgress: true
            )
            .accessibilityIdentifier("googleHealth.loading")

        case .disconnected:
            statusRow(
                title: "Not connected",
                detail: "Connect the Google account used by Fitbit to import approved health data.",
                systemImage: "link.badge.plus",
                tint: .biteInkMuted
            )
            actionButton("Connect Google Health", systemImage: "link") {
                Task { await model.connect() }
            }
            .accessibilityIdentifier("googleHealth.connect")

        case .authorizing:
            statusRow(
                title: "Waiting for Google",
                detail: "Finish reviewing permissions in the secure browser window.",
                systemImage: "person.badge.key.fill",
                tint: .biteHydration,
                showsProgress: true
            )
            .accessibilityIdentifier("googleHealth.authorizing")

        case .connected(let connection):
            statusRow(
                title: "Connected",
                detail: statusDetail(connection),
                systemImage: "checkmark.circle.fill",
                tint: .biteRingRecovery
            )
            .accessibilityIdentifier("googleHealth.connected")
            actionButton(model.isSyncing ? "Syncing…" : "Sync now", systemImage: "arrow.triangle.2.circlepath") {
                Task { await model.syncNow() }
            }
            .disabled(model.isSyncing)
            .accessibilityHint(model.isSyncing ? "A sync is already in progress" : "Imports the latest supported Google Health records")
            if let message = model.syncMessage {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Button(role: .destructive) {
                showDisconnectConfirmation = true
            } label: {
                Label("Disconnect Google Health", systemImage: "link.badge.minus")
            }
            .accessibilityHint("Revokes Bite access and deletes health data previously imported from Google.")

        case .reauthorizationRequired(let connection):
            statusRow(
                title: "Reconnect required",
                detail: reauthorizationDetail(connection),
                systemImage: "exclamationmark.arrow.triangle.2.circlepath",
                tint: .biteWarning
            )
            .accessibilityIdentifier("googleHealth.reauthorizationRequired")
            actionButton("Reconnect Google Health", systemImage: "arrow.clockwise") {
                Task { await model.connect() }
            }

        case .disconnecting:
            statusRow(
                title: "Disconnecting",
                detail: "Revoking access and deleting imported Google health data…",
                systemImage: "link.badge.minus",
                tint: .biteWarning,
                showsProgress: true
            )
            .accessibilityIdentifier("googleHealth.disconnecting")

        case .revocationPending:
            statusRow(
                title: "Revocation pending",
                detail: "Bite has stopped using the connection. Google revocation is still being confirmed.",
                systemImage: "clock.badge.exclamationmark",
                tint: .biteWarning
            )
            .accessibilityIdentifier("googleHealth.revocationPending")
            actionButton("Refresh status", systemImage: "arrow.clockwise") {
                Task { await model.load() }
            }

        case .failed(let message):
            statusRow(
                title: "Connection unavailable",
                detail: message,
                systemImage: "exclamationmark.triangle.fill",
                tint: .biteRed
            )
            .accessibilityIdentifier("googleHealth.error")
            actionButton("Try again", systemImage: "arrow.clockwise") {
                Task { await model.load() }
            }
        }
    }

    private var visibleConnection: GoogleHealthConnectionDTO? {
        switch model.phase {
        case .connected(let connection), .reauthorizationRequired(let connection):
            return connection
        case .revocationPending(let connection):
            return connection
        default:
            return nil
        }
    }

    private func statusRow(
        title: String,
        detail: String,
        systemImage: String,
        tint: Color,
        showsProgress: Bool = false
    ) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(tint.opacity(0.13))
                if showsProgress {
                    ProgressView()
                        .tint(tint)
                } else {
                    Image(systemName: systemImage)
                        .font(.system(size: 19, weight: .semibold))
                        .foregroundStyle(tint)
                }
            }
            .frame(width: 42, height: 42)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.headline)
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    private func actionButton(
        _ title: String,
        systemImage: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Label(title, systemImage: systemImage)
                .frame(maxWidth: .infinity, alignment: .center)
        }
        .disabled(model.isBusy)
    }

    private func dataRow(_ title: String, detail: String, icon: String) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: icon)
                .foregroundStyle(.biteRed)
        }
        .accessibilityElement(children: .combine)
    }

    private func statusDetail(_ connection: GoogleHealthConnectionDTO) -> String {
        if let lastSyncDate = connection.lastSyncDate {
            return "Last synced \(lastSyncDate.formatted(.relative(presentation: .named)))."
        }
        if let connectedDate = connection.connectedDate {
            return "Connected \(connectedDate.formatted(.relative(presentation: .named))). No Google health data has been imported yet."
        }
        return "Access is active. No Google health data has been imported yet."
    }

    private func reauthorizationDetail(_ connection: GoogleHealthConnectionDTO) -> String {
        if !connection.missingScopes.isEmpty {
            return "Google permissions changed. Reconnect to review the missing access."
        }
        return "Your Google authorization expired or was revoked. Reconnect to continue syncing."
    }

    private static func readableScope(_ scope: String) -> String {
        switch scope {
        case let value where value.hasSuffix("googlehealth.activity_and_fitness.readonly"):
            return "Activity and fitness"
        case let value where value.hasSuffix("googlehealth.health_metrics_and_measurements.readonly"):
            return "Health measurements"
        case let value where value.hasSuffix("googlehealth.sleep.readonly"):
            return "Sleep"
        default:
            return "Additional Google permission"
        }
    }
}
