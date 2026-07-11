import SwiftUI

struct AppleHealthSettingsView: View {
    @Bindable var vm: SettingsViewModel
    @State private var syncModel: AppleHealthSyncModel

    init(vm: SettingsViewModel, syncModel: AppleHealthSyncModel? = nil) {
        self.vm = vm
        _syncModel = State(initialValue: syncModel ?? AppleHealthSyncModel())
    }

    var body: some View {
        Form {
            Section {
                Toggle("Use Apple Health", isOn: Bindable(vm).draftProfile.healthEnabled)

                syncStatus

                if syncModel.report?.permissionRequestState == .shouldRequest {
                    Button {
                        Task { await requestAccessAndSync() }
                    } label: {
                        Label("Review Health access", systemImage: "heart.text.clipboard")
                    }
                    .disabled(syncModel.isBusy)
                } else {
                    Button {
                        Task { await syncModel.sync(profile: vm.draftProfile) }
                    } label: {
                        Label("Sync now", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .disabled(syncModel.isBusy || !vm.draftProfile.healthEnabled)
                }
            } header: {
                Text("Connection")
            } footer: {
                Text("Apple does not tell apps whether read access was denied. Bite only reports samples it can actually read; “no readable data” never means a confirmed denial.")
            }

            Section {
                Toggle("Send calories", isOn: Bindable(vm).draftProfile.healthSendCalories)
                Toggle("Send macronutrients", isOn: Bindable(vm).draftProfile.healthSendMacros)
            } header: {
                Text("Write data")
            }

            Section {
                Toggle("Active calories", isOn: Bindable(vm).draftProfile.healthReadBurnedCalories)
                Toggle("Resting energy", isOn: Bindable(vm).draftProfile.healthReadRestingEnergy)
                Toggle("Steps", isOn: Bindable(vm).draftProfile.healthReadSteps)
                Toggle("Workouts", isOn: Bindable(vm).draftProfile.healthReadWorkouts)
            } header: {
                Text("Read data")
            }

            if let report = syncModel.report {
                Section("Data availability") {
                    ForEach(report.categories) { category in
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: category.isFresh() ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                                .foregroundStyle(category.isFresh() ? .biteRingRecovery : .biteWarning)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(category.title)
                                Text(category.detail(permission: report.permissionRequestState))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }

                    Label {
                        Text("Apple body and basal temperature are synced as absolute Celsius measurements. Fitbit skin-temperature change remains a distinct baseline-relative signal; Bite never converts one into the other.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } icon: {
                        Image(systemName: "thermometer.medium")
                            .foregroundStyle(.biteInkMuted)
                    }
                }
            }

            Section {
                Button {
                    // Open Health app
                    if let url = URL(string: "x-apple-health://") {
                        UIApplication.shared.open(url)
                    }
                } label: {
                    HStack {
                        Image(systemName: "questionmark.circle")
                        Text("Not seeing your data? Open Apple Health")
                    }
                }
            }
        }
        .navigationTitle("Apple Health")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            guard case .idle = syncModel.phase else { return }
            await syncModel.load()
        }
        .onChange(of: vm.draftProfile.healthEnabled) { _, enabled in
            vm.debounceSave()
            guard enabled else { return }
            Task {
                if syncModel.report?.permissionRequestState == .shouldRequest {
                    await requestAccessAndSync()
                } else {
                    await syncModel.sync(profile: vm.draftProfile)
                }
            }
        }
    }

    @ViewBuilder
    private var syncStatus: some View {
        switch syncModel.phase {
        case .idle, .loading:
            HStack { ProgressView(); Text("Checking Apple Health…") }
        case .requestingAccess:
            HStack { ProgressView(); Text("Waiting for Health access…") }
        case .syncing:
            HStack { ProgressView(); Text("Syncing source-attributed samples…") }
        case .ready(let report):
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text(report.permissionRequestState == .shouldRequest ? "Access not requested" : "Health access reviewed")
                    Text(syncDetail(report))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } icon: {
                Image(systemName: report.readableCategoryCount > 0 ? "heart.fill" : "heart.slash")
                    .foregroundStyle(report.readableCategoryCount > 0 ? .biteRed : .biteInkMuted)
            }
        case .failed(let message, _):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(.biteRed)
        }
    }

    private func syncDetail(_ report: AppleHealthSyncReport) -> String {
        guard let date = report.lastSuccessfulSyncAt else {
            return report.readableCategoryCount == 0 ? "No readable samples synced yet" : "Readable data found; sync has not completed"
        }
        return "Last synced \(date.formatted(date: .abbreviated, time: .shortened)) • \(report.readableCategoryCount) categories readable"
    }

    private func requestAccessAndSync() async {
        let succeeded = await syncModel.requestAccessAndSync(profile: vm.draftProfile)
        guard succeeded else { return }
        vm.draftProfile.healthEnabled = true
        vm.debounceSave()
    }
}
