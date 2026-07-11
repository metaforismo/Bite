import SwiftUI
import SwiftData

@main
struct BiteApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var userProfile: UserProfile = .default
    @State private var isLoading = true
    @State private var showV2Welcome = false
    @State private var showV2MiniOnboarding = false
    @State private var pendingDeepLink: BiteDeepLink?
    @State private var authSession: AuthSession?
    @State private var deletionRecoveryError: String?
    @State private var showDeletionRecoverySignIn = false

    private let v2OnboardingMarkerKey = "bite_v2_onboarding_seen"

    private var isUITesting: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("-bite-ui-testing")
        #else
        false
        #endif
    }

    init() {
        UIWindow.appearance().backgroundColor = UIColor(Color.biteBackground)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-bite-ui-testing") {
            var profile = UserProfile.default
            profile.name = "Test User"
            profile.hasCompletedOnboarding = true
            profile.healthEnabled = false
            _userProfile = State(initialValue: profile)
            _isLoading = State(initialValue: false)
        }
        #endif
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if isUITesting {
                    BiteShell(userProfile: $userProfile, pendingDeepLink: $pendingDeepLink)
                } else if BiteModelContainer.startupErrorDescription != nil {
                    dataStoreRecoveryScreen
                } else if let deletionRecoveryError {
                    deletionRecoveryScreen(message: deletionRecoveryError)
                } else if isLoading {
                    launchScreen
                        .ignoresSafeArea()
                } else if !userProfile.hasCompletedOnboarding {
                    OnboardingView { completedProfile in
                        UserDefaults.standard.set(true, forKey: v2OnboardingMarkerKey)
                        withAnimation(.easeInOut(duration: 0.5)) {
                            userProfile = completedProfile
                        }
                    }
                    .transition(.opacity)
                } else if authSession == nil {
                    SignInView { session in
                        authSession = session
                    }
                    .transition(.opacity)
                } else {
                    BiteShell(userProfile: $userProfile, pendingDeepLink: $pendingDeepLink)
                        .transition(.opacity)
                        .sheet(isPresented: $showV2Welcome) {
                            V2WelcomeSheet(
                                onSetupNewFeatures: {
                                    showV2Welcome = false
                                    showV2MiniOnboarding = true
                                },
                                onSkip: {
                                    UserDefaults.standard.set(true, forKey: v2OnboardingMarkerKey)
                                    showV2Welcome = false
                                }
                            )
                            .interactiveDismissDisabled()
                        }
                        .fullScreenCover(isPresented: $showV2MiniOnboarding) {
                            V2MiniOnboardingView(profile: userProfile) { updated in
                                UserDefaults.standard.set(true, forKey: v2OnboardingMarkerKey)
                                userProfile = updated
                                showV2MiniOnboarding = false
                            }
                        }
                }
            }
            .background(Color.biteBackground)
            .ignoresSafeArea()
            .animation(.easeInOut(duration: 0.4), value: userProfile.hasCompletedOnboarding)
            .animation(.easeInOut(duration: 0.25), value: authSession != nil)
            .onOpenURL { url in
                if let link = BiteDeepLink(url: url) {
                    pendingDeepLink = link
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .biteAuthSessionDidChange)) { _ in
                authSession = AuthService.shared.session
            }
            .onChange(of: DeepLinkBox.shared.pending, initial: true) { _, link in
                if let link {
                    pendingDeepLink = link
                    DeepLinkBox.shared.pending = nil
                }
            }
            .task {
                guard !isUITesting else { return }
                authSession = AuthService.shared.session
                switch AccountDeletionRecoveryStore.recoveryState() {
                case .pending, .failed, .completed:
                    await resumePendingDeletion()
                    return
                case .none, .keyOnly:
                    break
                }
                let loaded = StorageService.shared.loadProfile()
                withAnimation(.easeOut(duration: 0.3)) {
                    userProfile = loaded
                    isLoading = false
                }

                if loaded.hasCompletedOnboarding {
                    NotificationService.shared.scheduleReminderIfNeeded()
                    NotificationService.shared.scheduleDailyReview()

                    // Upgrade-from-V1 path: if the user already completed legacy
                    // onboarding (no V2 marker), show the welcome sheet once.
                    let v2Seen = UserDefaults.standard.bool(forKey: v2OnboardingMarkerKey)
                    if !v2Seen {
                        try? await Task.sleep(nanoseconds: 600_000_000)
                        showV2Welcome = true
                    }
                }
            }
            .task(id: "\(authSession?.uid ?? "signed-out"):\(userProfile.healthEnabled)") {
                guard authSession != nil, userProfile.healthEnabled else { return }
                _ = try? await AppleHealthSyncService.shared.sync(profile: userProfile)
            }
        }
        #if DEBUG
        .modelContainer(isUITesting ? BiteModelContainer.uiTesting : BiteModelContainer.shared)
        #else
        .modelContainer(BiteModelContainer.shared)
        #endif
    }

    private var launchScreen: some View {
        ZStack {
            Color.biteBackground
                .ignoresSafeArea()

            VStack(spacing: 16) {
                Image("BiteLogo")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 80, height: 80)
                    .clipShape(.rect(cornerRadius: 18))

                Text("Bite")
                    .font(.largeTitle.bold())
                    .foregroundStyle(.primary)
            }
        }
    }

    private var dataStoreRecoveryScreen: some View {
        VStack(spacing: 18) {
            Image(systemName: "externaldrive.badge.exclamationmark")
                .font(.system(size: 44, weight: .semibold))
                .foregroundStyle(.orange)
            Text("Bite couldn't open your health data")
                .font(.title2.bold())
                .multilineTextAlignment(.center)
            Text("Your local data has not been deleted. Close Bite and try again after updating the app. If the issue continues, contact support before reinstalling.")
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let detail = BiteModelContainer.startupErrorDescription {
                Text(detail)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(5)
                    .textSelection(.enabled)
            }
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.biteBackground)
    }

    private func deletionRecoveryScreen(message: String) -> some View {
        VStack(spacing: 18) {
            Image(systemName: "trash.slash")
                .font(.system(size: 44, weight: .semibold))
                .foregroundStyle(.orange)
            Text("Finish clearing this device")
                .font(.title2.bold())
            Text("Your Bite account deletion was accepted, but local cleanup did not finish. Bite keeps the data boundary closed until cleanup succeeds.")
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Text(message)
                .font(.caption)
                .foregroundStyle(.secondary)
            recoveryActionControl
            .buttonStyle(.borderedProminent)
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.biteBackground)
        .fullScreenCover(isPresented: $showDeletionRecoverySignIn) {
            SignInView { session in
                authSession = session
                showDeletionRecoverySignIn = false
                Task { await resumePendingDeletion() }
            }
        }
    }

    @ViewBuilder
    private var recoveryActionControl: some View {
        switch AccountDeletionRecoveryStore.recoveryAction(currentUID: authSession?.uid) {
        case .signIn:
            Button("Sign in to continue deletion") {
                showDeletionRecoverySignIn = true
            }
        case .resumeCloud:
            Button("Check deletion status") {
                Task { await resumePendingDeletion() }
            }
        case .restartCloud:
            Button("Retry cloud deletion") {
                Task { await resumePendingDeletion() }
            }
        case .finishLocalCleanup:
            Button("Retry local cleanup") {
                Task { await resumePendingDeletion() }
            }
        case .continueApp:
            EmptyView()
        }
    }

    @MainActor
    private func resumePendingDeletion() async {
        deletionRecoveryError = nil
        do {
            let action = AccountDeletionRecoveryStore.recoveryAction(
                currentUID: authSession?.uid
            )
            if action == .signIn {
                showDeletionRecoverySignIn = true
                return
            }
            if action == .restartCloud {
                guard let uid = authSession?.uid else { throw BiteAPIError.notAuthenticated }
                try AccountDeletionRecoveryStore.restartAfterFailure(currentUID: uid)
                try await CloudPrivacyService.shared.deleteAccount(currentUID: uid)
            } else if action == .resumeCloud {
                guard let uid = authSession?.uid else {
                    throw CloudPrivacyError.jobFailed("Sign in again to verify that cloud deletion completed. Local data has not been cleared.")
                }
                try await CloudPrivacyService.shared.deleteAccount(currentUID: uid)
            }
            guard AccountDeletionRecoveryStore.load()?.cloudCompleted == true else {
                throw CloudPrivacyError.jobFailed("Cloud deletion has not completed. Local data has not been cleared.")
            }
            try await StorageService.shared.eraseAllUserData {
                try AuthService.shared.signOut()
            }
            userProfile = .default
            authSession = nil
            isLoading = false
        } catch {
            deletionRecoveryError = error.localizedDescription
        }
    }
}
