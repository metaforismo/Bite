import SwiftUI

struct SettingsView: View {
    private struct ArchiveShareItem: Identifiable {
        let id = UUID()
        let url: URL
    }

    @Binding var userProfile: UserProfile
    @Environment(\.openURL) private var openURL
    @State private var vm: SettingsViewModel?
    @State private var localArchiveShareItem: ArchiveShareItem?
    @State private var localArchiveURLPendingCleanup: URL?
    @State private var isGeneratingLocalArchive = false
    @State private var isGeneratingCloudArchive = false
    @State private var localArchiveError: String?
    @State private var showEraseConfirmation = false
    @State private var showSignOutConfirmation = false
    @State private var showAccountDeletion = false
    @State private var destructiveActionError: String?

    private let appVersion: String = {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(version) (\(build))"
    }()

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                if let vm {
                    settingsContent(vm: vm)
                        .onChange(of: vm.draftProfile) {
                            vm.debounceSave()
                        }
                }

                if vm?.showSavedToast == true {
                    savedToast
                }
            }
        }
        .onAppear {
            if vm == nil {
                let settingsVM = SettingsViewModel(profile: userProfile)
                settingsVM.onProfileUpdate = { newProfile in
                    userProfile = newProfile
                }
                vm = settingsVM
            } else {
                vm?.draftProfile = userProfile
            }
        }
        .confirmationDialog(
            "Erase all local Bite data?",
            isPresented: $showEraseConfirmation,
            titleVisibility: .visible
        ) {
            Button("Erase local data", role: .destructive) {
                Task { await eraseLocalDataAndResetProfile() }
            }
        } message: {
            Text("This permanently removes local nutrition, journal, health, lab, coach, workout, photo, and onboarding data from this device.")
        }
        .confirmationDialog(
            "Sign out and erase local data?",
            isPresented: $showSignOutConfirmation,
            titleVisibility: .visible
        ) {
            Button("Sign out and erase", role: .destructive) {
                Task { await signOutAndEraseLocalData() }
            }
        } message: {
            Text("Bite clears this device before another account can sign in. Data already stored in your cloud account is not deleted.")
        }
        .alert("Action couldn't be completed", isPresented: Binding(
            get: { destructiveActionError != nil },
            set: { if !$0 { destructiveActionError = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(destructiveActionError ?? "Please try again.")
        }
        .alert("Archive couldn't be created", isPresented: Binding(
            get: { localArchiveError != nil },
            set: { if !$0 { localArchiveError = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(localArchiveError ?? "Please try again.")
        }
    }

    @ViewBuilder
    private func settingsContent(vm: SettingsViewModel) -> some View {
        Form {
            // 1. Profile
            Section("Profile") {
                HStack {
                    Label("Name", systemImage: "person.fill")
                    Spacer()
                    TextField("Your name", text: Bindable(vm).draftProfile.name)
                        .multilineTextAlignment(.trailing)
                        .foregroundStyle(.secondary)
                }
                HStack {
                    Label("Email", systemImage: "envelope.fill")
                    Spacer()
                    TextField("Your email", text: Bindable(vm).draftProfile.email)
                        .multilineTextAlignment(.trailing)
                        .foregroundStyle(.secondary)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                }
            }

            // 2. Goals & Targets
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    if let tdee = vm.dailyBurn {
                        HStack {
                            Text("Estimated TDEE")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text("\(tdee) kcal/day")
                                .font(.caption)
                                .fontWeight(.medium)
                        }
                    }
                    HStack(spacing: 16) {
                        goalMini(value: "\(vm.draftProfile.calorieGoal)", label: "Cal", color: .biteOrange)
                        goalMini(value: String(format: "%.0f", vm.draftProfile.proteinGoal), label: "Pro", color: .biteBlue)
                        goalMini(value: String(format: "%.0f", vm.draftProfile.carbsGoal), label: "Carb", color: .biteOrange)
                        goalMini(value: String(format: "%.0f", vm.draftProfile.fatGoal), label: "Fat", color: .biteRed)
                    }
                }

                NavigationLink {
                    NutritionGoalsView(vm: vm)
                } label: {
                    Label("Nutrition goals", systemImage: "target")
                }
            } header: {
                Text("Goals & Targets")
            }

            // 3. Health Profile
            Section {
                VStack(alignment: .leading, spacing: 4) {
                    if let weight = vm.draftProfile.weightKg {
                        HStack {
                            Text("Current weight")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text(String(format: "%.1f kg", weight))
                                .font(.caption)
                                .fontWeight(.medium)
                        }
                    }
                    if let activity = vm.draftProfile.activityLevel {
                        HStack {
                            Text("Activity")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text(activity.rawValue)
                                .font(.caption)
                                .fontWeight(.medium)
                        }
                    }
                }

                NavigationLink {
                    HealthProfileView(vm: vm)
                } label: {
                    Label("Health profile", systemImage: "heart.fill")
                }
            } header: {
                Text("Health Profile")
            }

            // 4. Weight Tracking
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        if let last = vm.lastWeight {
                            Text(String(format: "%.1f kg", last))
                                .font(.title3)
                                .fontWeight(.bold)
                                .fontDesign(.rounded)
                        } else {
                            Text("No data")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        if let change = vm.monthlyWeightChange {
                            Text(String(format: "%+.1f kg this month", change))
                                .font(.caption)
                                .foregroundStyle(change < 0 ? .green : change > 0 ? .orange : .secondary)
                        }
                    }
                    Spacer()
                }

                NavigationLink {
                    WeightTrackingView(vm: vm)
                } label: {
                    Label("Weight history", systemImage: "chart.line.uptrend.xyaxis")
                }
            } header: {
                Text("Weight Tracking")
            }

            // 5. Saved Meals
            Section {
                HStack {
                    Label("Saved meals", systemImage: "bookmark.fill")
                    Spacer()
                    Text("\(vm.savedMealsCount)")
                        .foregroundStyle(.secondary)
                }

                NavigationLink {
                    SavedMealsView(vm: vm)
                } label: {
                    Label("Manage saved", systemImage: "list.bullet")
                }
            } header: {
                Text("Saved Meals")
            }

            // 6. Preferences
            Section {
                Picker("Calorie bias", selection: Bindable(vm).draftProfile.calorieBias) {
                    Text("Not specified").tag(nil as CalorieBias?)
                    ForEach(CalorieBias.allCases, id: \.self) { bias in
                        Text(bias.rawValue).tag(bias as CalorieBias?)
                    }
                }

                Toggle("Use location for restaurants", isOn: Bindable(vm).draftProfile.useLocationForRestaurants)

                Toggle("Daily reminders", isOn: Bindable(vm).draftProfile.dailyRemindersEnabled)

                if vm.draftProfile.dailyRemindersEnabled {
                    Picker("Frequency", selection: Bindable(vm).draftProfile.reminderFrequency) {
                        ForEach(ReminderFrequency.allCases, id: \.self) { freq in
                            Text(freq.rawValue).tag(freq)
                        }
                    }
                }
            } header: {
                Text("Preferences")
            }

            // 7. Health data sources
            Section {
                NavigationLink {
                    HealthDataSourcesView(vm: vm)
                } label: {
                    Label("Manage health sources", systemImage: "heart.text.clipboard")
                }
            } header: {
                Text("Health Data")
            } footer: {
                Text("Connect Apple Health and Google Health sources, including Fitbit data.")
            }

            // 8. Device Settings
            Section {
                Toggle("Automatic time zone", isOn: Bindable(vm).draftProfile.automaticTimeZone)

                Picker("Dictation language", selection: Bindable(vm).draftProfile.dictationLanguage) {
                    ForEach(DictationLanguage.allCases, id: \.self) { lang in
                        Text(lang.rawValue).tag(lang)
                    }
                }
            } header: {
                Text("Device")
            }

            // 9. Subscription
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Trial")
                            .font(.headline)
                        Text("Trial version active")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(.green)
                }
            } header: {
                Text("Subscription")
            }

            // 10. System Actions
            Section {
                NavigationLink {
                    AboutView()
                } label: {
                    Label("About Bite", systemImage: "info.circle")
                }

                Button {
                    if let url = URL(string: "mailto:francescogiannicola1@gmail.com?subject=Bite%20Feedback") {
                        openURL(url)
                    }
                } label: {
                    Label("Send feedback", systemImage: "envelope")
                }

                Button {
                    if let url = URL(string: "mailto:francescogiannicola1@gmail.com?subject=Bite%20Support") {
                        openURL(url)
                    }
                } label: {
                    Label("Contact us", systemImage: "questionmark.circle")
                }
            } header: {
                Text("Support")
            }

            Section {
                Button {
                    Task { await generateLocalPrivacyArchive(with: vm) }
                } label: {
                    HStack {
                        Label("Export local privacy archive", systemImage: "square.and.arrow.up")
                        Spacer()
                        if isGeneratingLocalArchive {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityLabel("Creating local privacy archive")
                        }
                    }
                }
                .disabled(isGeneratingLocalArchive)

                Button {
                    Task { await generateCloudPrivacyArchive() }
                } label: {
                    HStack {
                        Label("Export cloud account archive", systemImage: "icloud.and.arrow.down")
                        Spacer()
                        if isGeneratingCloudArchive {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityLabel("Creating cloud account archive")
                        }
                    }
                }
                .disabled(isGeneratingCloudArchive || isGeneratingLocalArchive)

                Button(role: .destructive) {
                    showEraseConfirmation = true
                } label: {
                    Label("Erase all local data", systemImage: "trash")
                }

                Button(role: .destructive) {
                    showSignOutConfirmation = true
                } label: {
                    Label("Sign out and erase local data", systemImage: "rectangle.portrait.and.arrow.right")
                }

                Button("Delete Bite account and cloud data", role: .destructive) {
                    showAccountDeletion = true
                }
            } header: {
                Text("Data")
            } footer: {
                Text("Local export includes all \(BiteModelContainer.userDataModels.count) local models, photos, settings, and widget data. Cloud export separately captures server records and encrypted files. Both verify every entry with SHA-256.")
            }

            // Icon picker
            Section {
                AppIconPicker()
            } header: {
                Text("App Icon")
            }

            // App version
            Section {
                HStack {
                    Label("Version", systemImage: "gear")
                    Spacer()
                    Text(appVersion)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle("Settings")
        .sheet(item: $localArchiveShareItem, onDismiss: removeSharedLocalArchive) { item in
            ShareSheet(url: item.url)
        }
        .sheet(isPresented: $showAccountDeletion) {
            AccountDeletionSheet(
                provider: AuthService.shared.session?.provider ?? .anonymous,
                finishLocalCleanup: completeDeletedAccountLocalCleanup
            )
        }
    }

    private func goalMini(value: String, label: String, color: Color) -> some View {
        VStack(spacing: 2) {
            Text(value)
                .font(.subheadline)
                .fontWeight(.bold)
                .fontDesign(.rounded)
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
    }

    private var savedToast: some View {
        HStack(spacing: 6) {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
            Text("Saved")
                .font(.subheadline.weight(.medium))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: .capsule)
        .transition(.move(edge: .top).combined(with: .opacity))
        .padding(.top, 8)
    }

    private func eraseLocalDataAndResetProfile() async {
        guard let vm else {
            destructiveActionError = "Settings are still loading. Please try again."
            return
        }
        do {
            try await vm.eraseAllLocalData {
                userProfile = .default
                vm.draftProfile = .default
            }
        } catch {
            destructiveActionError = error.localizedDescription
        }
    }

    private func signOutAndEraseLocalData() async {
        guard let vm else {
            destructiveActionError = "Settings are still loading. Please try again."
            return
        }
        do {
            try await vm.eraseAllLocalData {
                userProfile = .default
                try AuthService.shared.signOut()
            }
        } catch {
            destructiveActionError = error.localizedDescription
        }
    }

    private func generateLocalPrivacyArchive(with vm: SettingsViewModel) async {
        isGeneratingLocalArchive = true
        localArchiveError = nil
        await Task.yield()
        do {
            let url = try await vm.generateLocalPrivacyArchive()
            localArchiveURLPendingCleanup = url
            localArchiveShareItem = ArchiveShareItem(url: url)
        } catch {
            localArchiveError = error.localizedDescription
        }
        isGeneratingLocalArchive = false
    }

    private func generateCloudPrivacyArchive() async {
        isGeneratingCloudArchive = true
        localArchiveError = nil
        do {
            let url = try await CloudPrivacyService.shared.generateCloudArchive()
            localArchiveURLPendingCleanup = url
            localArchiveShareItem = ArchiveShareItem(url: url)
        } catch {
            localArchiveError = error.localizedDescription
        }
        isGeneratingCloudArchive = false
    }

    private func completeDeletedAccountLocalCleanup() async throws {
        guard let vm else {
            throw BiteAPIError.configuration("Settings are still loading.")
        }
        try await vm.eraseAllLocalData {
            userProfile = .default
            try AuthService.shared.signOut()
        }
    }

    private func removeSharedLocalArchive() {
        guard let url = localArchiveURLPendingCleanup else { return }
        try? FileManager.default.removeItem(at: url)
        localArchiveURLPendingCleanup = nil
    }
}

// MARK: - Share Sheet

private struct ShareSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

#Preview {
    @Previewable @State var profile = UserProfile.default
    SettingsView(userProfile: $profile)
}
