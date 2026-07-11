import SwiftUI

struct HealthDataSourcesView: View {
    @Bindable var vm: SettingsViewModel

    var body: some View {
        Form {
            Section {
                NavigationLink {
                    AppleHealthSettingsView(vm: vm)
                } label: {
                    sourceRow(
                        title: "Apple Health",
                        subtitle: "Manage on-device permissions",
                        systemImage: "heart.fill",
                        tint: .biteRed
                    )
                }

                NavigationLink {
                    GoogleHealthSettingsView()
                } label: {
                    sourceRow(
                        title: "Google Health",
                        subtitle: "Fitbit and Google health data",
                        systemImage: "waveform.path.ecg.rectangle",
                        tint: .biteHydration
                    )
                }
                .accessibilityIdentifier("healthSource.googleHealth")
            } header: {
                Text("Sources")
            } footer: {
                Text("Apple Health is read on this iPhone. Supported Fitbit data syncs through your Google account; Bite does not connect directly to a wearable over Bluetooth.")
            }

            Section("Privacy") {
                Label {
                    Text("You choose each data source. Google credentials and refresh tokens stay on Bite's secure backend and are never stored in this app.")
                } icon: {
                    Image(systemName: "lock.shield.fill")
                        .foregroundStyle(.biteRingRecovery)
                }
            }
        }
        .navigationTitle("Health Data Sources")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func sourceRow(
        title: String,
        subtitle: String,
        systemImage: String,
        tint: Color
    ) -> some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 34, height: 34)
                .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .foregroundStyle(.primary)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}
