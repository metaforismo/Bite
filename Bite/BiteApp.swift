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

    private let v2OnboardingMarkerKey = "bite_v2_onboarding_seen"

    init() {
        UIWindow.appearance().backgroundColor = UIColor(Color.biteBackground)
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if BiteModelContainer.startupErrorDescription != nil {
                    dataStoreRecoveryScreen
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
                let loaded = StorageService.shared.loadProfile()
                authSession = AuthService.shared.session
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
        .modelContainer(BiteModelContainer.shared)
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
}
