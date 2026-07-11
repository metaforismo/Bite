import SwiftUI
import SwiftData

struct TodayView: View {
    @Binding var userProfile: UserProfile
    @Environment(BiteRouter.self) private var router

    @Query(sort: [SortDescriptor(\SDFoodEntry.createdAt, order: .forward)])
    private var allEntries: [SDFoodEntry]

    @Query(sort: [SortDescriptor(\SDActivityStatus.startedAt, order: .reverse)])
    private var activityStatuses: [SDActivityStatus]

    @Query(filter: #Predicate<SDDrinkEntry> { $0.kindRaw == "water" })
    private var allWater: [SDDrinkEntry]

    @State private var hrv: Double? = nil
    @State private var rhr: Double? = nil
    @State private var sleepHours: Double? = nil
    @State private var steps: Int? = nil
    @State private var activeEnergyKcal: Double? = nil
    @State private var healthSnapshot: HealthSnapshot?
    @State private var unifiedHealth = UnifiedHealthPresentationModel()
    @State private var dailyInsight: String? = nil
    @State private var showingSleepDetail = false
    @State private var showingSettings = false

    private var currentStatus: SDActivityStatus? { activityStatuses.first }
    private var currentStatusKind: ActivityStatusKind { currentStatus?.kind ?? .active }
    private var statusDays: Int { currentStatus?.daysActive ?? 0 }

    private let healthKit = HealthKitService.shared

    var body: some View {
        let projection = makeDashboardProjection()
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                date
                statusPills
                dashboardSection(projection)
                UnifiedHealthPresentationCard(phase: unifiedHealth.phase, limit: 4, ordering: .todayVitals) {
                    Task { await unifiedHealth.load(forceRefresh: true) }
                }
                .padding(.horizontal, 20)
                .accessibilityIdentifier("today.unifiedHealth")
                if let healthSnapshot {
                    HealthSignalQualityCard(quality: HealthSignalQuality(snapshot: healthSnapshot))
                        .padding(.horizontal, 20)
                }
                coachBriefSection
                quickLogSection
                compactTimelineSection(projection)
            }
            .padding(.horizontal, 0)
        }
        .scrollIndicators(.hidden)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .contentMargins(.bottom, 12, for: .scrollContent)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            async let localRefresh: Void = refresh()
            async let unifiedRefresh: Void = unifiedHealth.load()
            _ = await (localRefresh, unifiedRefresh)
        }
        .onChange(of: projection) { _, newValue in writeWidgetSnapshot(projection: newValue) }
        .sheet(isPresented: $showingSleepDetail) {
            SleepDetailView(
                router: router,
                lastNightSleepHours: sleepHours,
                sleepTargetHours: Double(userProfile.sleepTargetHours)
            )
        }
        .sheet(isPresented: $showingSettings) {
            SettingsView(userProfile: $userProfile)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
    }

    // MARK: Sections

    private var header: some View {
        BiteTopBar(onBack: nil) {
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image("BiteLogo")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 28, height: 28)
                        .clipShape(.rect(cornerRadius: 7, style: .continuous))
                    Text("Bite")
                        .font(.system(size: 18, weight: .heavy))
                        .tracking(-0.4)
                        .foregroundStyle(.biteInk)
                }
                Spacer()
                Button {
                    BiteHaptics.impact(.light)
                    showingSettings = true
                } label: {
                    Circle()
                        .fill(
                            LinearGradient(
                                colors: [Color(hex: 0xFFD5D5), Color(hex: 0xC72E2E)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 36, height: 36)
                        .overlay(
                            Text(userProfile.name.first.map { String($0).uppercased() } ?? "B")
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(.white)
                        )
                        .shadow(color: .black.opacity(0.08), radius: 2, x: 0, y: 2)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Account")
                .accessibilityHint("Opens settings")
                .accessibilityIdentifier("today.account")
            }
        }
    }

    private var date: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Today")
                .font(.system(size: 30, weight: .heavy))
                .tracking(-1)
                .foregroundStyle(.biteInk)
            HStack(spacing: 4) {
                Text(Date(), format: .dateTime.weekday(.wide).month().day())
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.biteInkMuted)
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.biteInkMuted)
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
    }

    private var statusPills: some View {
        HStack(spacing: 10) {
            Button {
                router.openModal(.activityStatus)
            } label: {
                StatusPill(
                    systemImage: currentStatusKind.icon,
                    iconColor: statusIconColor,
                    title: statusTitle,
                    sub: statusSub,
                    tint: statusTint
                )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 20)
        .padding(.top, 6)
    }

    private var statusIconColor: Color {
        switch currentStatusKind {
        case .active: return Color(hex: 0x2BB36A)
        case .sick: return .biteWarning
        case .injured where statusDays >= 7: return .biteRed
        case .injured: return .biteOrange
        case .onBreak: return .biteInkMuted
        }
    }

    private var statusTint: Color {
        switch currentStatusKind {
        case .active: return Color(hex: 0x2BB36A).opacity(0.12)
        case .sick: return Color.biteWarning.opacity(0.14)
        case .injured where statusDays >= 7: return Color.biteRed.opacity(0.14)
        case .injured: return Color.biteOrange.opacity(0.14)
        case .onBreak: return Color.black.opacity(0.06)
        }
    }

    private var statusTitle: String {
        switch currentStatusKind {
        case .injured where statusDays >= 7: return "\(currentStatusKind.displayName) · 7d+"
        default: return currentStatusKind.displayName
        }
    }

    private var statusSub: String {
        if currentStatusKind == .active {
            return "Until changed"
        }
        return statusDays == 0 ? "Today" : "Day \(statusDays + 1)"
    }

    private func dashboardSection(_ projection: TodayDashboardProjection) -> some View {
        let nutritionProgress = projection.nutritionProgress(goalKcal: userProfile.calorieGoal)
        // Prefer a future validated server total, but never infer total sleep
        // by adding stages on-device. Until that aggregate exists, measured
        // HealthKit duration remains a clearly attributed local fallback.
        let selectedSleep = unifiedHealth.metric("sleep_duration")
        let selectedSteps = unifiedHealth.metric("steps")
        let remoteSleepAvailable = selectedSleep?.isAvailable == true
        let remoteStepsAvailable = selectedSteps?.isAvailable == true
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("TODAY DASHBOARD")
                    .font(.system(size: 12, weight: .bold))
                    .tracking(0.6)
                    .foregroundStyle(.biteInkMuted)
                Spacer()
                Text("Connected health")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.biteInkFaint)
            }

            LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                DashboardMetricCard(
                    title: "Recovery",
                    value: "—",
                    unit: "",
                    subtitle: recoveryBaselineSubtitle,
                    status: "Building baseline",
                    color: .biteRingRecovery,
                    progress: nil,
                    trend: []
                ) {
                    router.openChat(prefill: "Explain my recovery today using HRV, resting heart rate, sleep, and activity.")
                }

                DashboardMetricCard(
                    title: "Sleep",
                    value: remoteSleepAvailable ? (selectedSleep?.numberText ?? "—") : (sleepHours.map { String(format: "%.1f", $0) } ?? "—"),
                    unit: remoteSleepAvailable ? (selectedSleep?.unit ?? "") : (sleepHours == nil ? "" : "h"),
                    subtitle: remoteSleepAvailable ? presentationSubtitle(selectedSleep) : localFallbackSubtitle(metric: selectedSleep, hasValue: sleepHours != nil),
                    status: remoteSleepAvailable ? presentationStatus(selectedSleep) : localFallbackStatus(hasValue: sleepHours != nil),
                    color: .biteRingSleep,
                    progress: nil,
                    trend: []
                ) {
                    showingSleepDetail = true
                }

                DashboardMetricCard(
                    title: "Nutrition",
                    value: "\(projection.consumedKcal)",
                    unit: "kcal",
                    subtitle: "\(Int(projection.consumedProtein))g protein",
                    status: nutritionProgress >= 0.95 ? "Done" : "On track",
                    color: .biteRed,
                    progress: nutritionProgress,
                    trend: projection.kcalLast7Days
                ) {
                    router.openChat(prefill: "Review my nutrition today against my calories and macros.")
                }

                DashboardMetricCard(
                    title: "Activity",
                    value: remoteStepsAvailable ? (selectedSteps?.numberText ?? "—") : (steps.map(String.init) ?? "—"),
                    unit: remoteStepsAvailable ? (selectedSteps?.unit ?? "") : (steps == nil ? "" : "steps"),
                    subtitle: remoteStepsAvailable ? presentationSubtitle(selectedSteps) : localActivityFallbackSubtitle(metric: selectedSteps),
                    status: remoteStepsAvailable ? presentationStatus(selectedSteps) : localFallbackStatus(hasValue: steps != nil),
                    color: .biteCarbs,
                    progress: nil,
                    trend: []
                ) {
                    router.openChat(prefill: "What activity should I do today based on my recovery and goal?")
                }
            }
        }
        .padding(.horizontal, 20)
    }

    private func presentationSubtitle(_ metric: UnifiedHealthMetricDTO?) -> String {
        guard let metric else { return "Selecting best source" }
        if metric.isConflict { return "Sources disagree — not combined" }
        if metric.hasResolvedSourceDisagreement {
            return "\(metric.selectedSource?.displayName ?? "Preferred source") · sources disagree"
        }
        return metric.selectedSource?.displayName ?? "No source observation"
    }

    private func presentationStatus(_ metric: UnifiedHealthMetricDTO?) -> String {
        guard let metric else { return "Loading" }
        if metric.isConflict { return "Conflict" }
        guard metric.isAvailable else { return "Unavailable" }
        return metric.freshness == "fresh" ? "Current" : "Stale"
    }

    private func localFallbackSubtitle(metric: UnifiedHealthMetricDTO?, hasValue: Bool) -> String {
        guard hasValue else { return "No on-device Apple Health value" }
        if metric?.isConflict == true { return "On-device Apple Health · unified sources conflict" }
        switch unifiedHealth.phase {
        case .idle, .loading, .unavailable:
            return "On-device Apple Health · pending sync"
        case .loaded:
            return "On-device Apple Health"
        }
    }

    private func localActivityFallbackSubtitle(metric: UnifiedHealthMetricDTO?) -> String {
        guard steps != nil else { return "No on-device Apple Health value" }
        if metric?.isConflict == true { return "On-device Apple Health · unified sources conflict" }
        let pending: Bool
        switch unifiedHealth.phase {
        case .idle, .loading, .unavailable: pending = true
        case .loaded: pending = false
        }
        if let activeEnergyKcal {
            return "On-device Apple Health · \(Int(activeEnergyKcal)) active kcal\(pending ? " · pending sync" : "")"
        }
        return "On-device Apple Health\(pending ? " · pending sync" : "")"
    }

    private func localFallbackStatus(hasValue: Bool) -> String {
        hasValue ? "Local" : "Unavailable"
    }

    private var coachBriefSection: some View {
        let copy = StatusInsightCopy.copy(for: currentStatusKind, daysActive: statusDays)
        let message = dailyInsight ?? copy.message
        return Button {
            BiteHaptics.impact(.light)
            router.openChat(prefill: "Give me a concise plan for today using recovery, sleep, nutrition, and activity.")
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Label("Coach brief", systemImage: "sparkles")
                        .font(.system(size: 12, weight: .heavy))
                        .foregroundStyle(.biteInkMuted)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.biteInkFaint)
                }
                Text(message)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.biteInk)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Color.black.opacity(0.05), lineWidth: 1))
        }
        .buttonStyle(PressableScaleButtonStyle(pressedScale: 0.98))
        .padding(.horizontal, 20)
    }

    private var quickLogSection: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                quickLogButton("Food", icon: "fork.knife", color: .biteRed) {
                    router.openChat(prefill: "Log my last meal — what should I tell you?")
                }
                quickLogButton("Water", icon: "drop.fill", color: .biteHydration) {
                    router.openModal(.hydration)
                }
                quickLogButton("Caffeine", icon: "cup.and.saucer.fill", color: .biteCarbs) {
                    router.openModal(.caffeine)
                }
                quickLogButton("Status", icon: currentStatusKind.icon, color: statusIconColor) {
                    router.openModal(.activityStatus)
                }
                quickLogButton("Files", icon: "doc.badge.plus", color: .biteFat) {
                    router.openChat(thenPlus: true)
                }
            }
            .padding(.horizontal, 20)
        }
    }

    private func quickLogButton(_ title: String, icon: String, color: Color, action: @escaping () -> Void) -> some View {
        Button {
            BiteHaptics.selection()
            action()
        } label: {
            HStack(spacing: 7) {
                Image(systemName: icon)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(color)
                Text(title)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(.biteInk)
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .background(Color.white, in: Capsule())
            .overlay(Capsule().stroke(Color.black.opacity(0.05), lineWidth: 1))
        }
        .buttonStyle(PressableScaleButtonStyle(pressedScale: 0.96))
    }

    @ViewBuilder
    private func compactTimelineSection(_ projection: TodayDashboardProjection) -> some View {
        if !projection.todayEntries.isEmpty || userProfile.cycleTrackingEnabled {
            VStack(spacing: 10) {
                MealsTimelineCard(entries: projection.todayEntries, consumedKcal: projection.consumedKcal, goalKcal: userProfile.calorieGoal)
                    .askCoachContext("How's my nutrition looking today vs. my goals?")
                if userProfile.cycleTrackingEnabled {
                    CycleCard(
                        onLogTap: { router.openModal(.menstrualLog) },
                        onAskBite: { router.openChat(prefill: "Give me a cycle insight for today.") }
                    )
                }
            }
            .padding(.horizontal, 20)
        }
    }

    private var insightSection: some View {
        let copy = StatusInsightCopy.copy(for: currentStatusKind, daysActive: statusDays)
        let title = dailyInsight == nil ? copy.title : "Morning signal"
        let message = dailyInsight ?? copy.message
        return InsightCard(
            title: title,
            message: message,
            onTapViewMore: { router.openChat(prefill: copy.ctaPrefill) },
            heroImageName: "TakeItEasy"
        )
        .padding(.horizontal, 20)
    }

    /// Document upload entry — drives the "throw any health document at
    /// Bite" loop. Opens Coach with the file picker pre-launched.
    private var documentUploadSection: some View {
        Button {
            BiteHaptics.impact(.light)
            router.openChat(thenPlus: true)
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(Color(hex: 0xF4A532).opacity(0.15))
                    Image(systemName: "doc.badge.plus")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Color(hex: 0xF4A532))
                }
                .frame(width: 40, height: 40)

                VStack(alignment: .leading, spacing: 2) {
                    Text("Upload a health document")
                        .font(.system(size: 14, weight: .heavy))
                        .foregroundStyle(.biteInk)
                    Text("Lab PDF, prescription, photo — Bite reads it")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(.biteInkMuted)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.biteInkFaint)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(Color.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.black.opacity(0.06), lineWidth: 1))
        }
        .buttonStyle(PressableScaleButtonStyle(pressedScale: 0.97))
        .padding(.horizontal, 20)
    }

    // MARK: Data

    private func refresh() async {
        let snapshot = await healthKit.snapshot()
        await MainActor.run {
            healthSnapshot = snapshot
            hrv = snapshot.hrv
            rhr = snapshot.rhr
            sleepHours = snapshot.sleepHours
            steps = snapshot.steps
            activeEnergyKcal = snapshot.activeEnergyKcal
            writeWidgetSnapshot(projection: makeDashboardProjection())
        }
    }

    private func makeDashboardProjection(now: Date = Date()) -> TodayDashboardProjection {
        TodayDashboardProjection(foodEntries: allEntries, waterEntries: allWater, now: now)
    }

    private var recoveryBaselineSubtitle: String {
        guard let snapshot = healthSnapshot else { return "Checking health signals" }
        guard snapshot.hrv != nil, snapshot.rhr != nil, snapshot.sleepHours != nil else {
            return "Needs HRV, RHR, and sleep"
        }
        guard snapshot.hrvBaseline60d != nil, snapshot.rhrBaseline60d != nil else {
            return "Needs a personal baseline"
        }
        return "Validated score not available"
    }

    private func writeWidgetSnapshot(projection: TodayDashboardProjection) {
        WidgetSnapshotService.write(
            BiteWidgetSnapshot(
                refreshedAt: Date(),
                nutritionPercent: projection.nutritionProgress(goalKcal: userProfile.calorieGoal),
                recoveryPercent: nil,
                sleepPercent: sleepHours.map { min(1, max(0, $0 / 8.0)) },
                consumedCalories: projection.consumedKcal,
                calorieGoal: userProfile.calorieGoal,
                protein: projection.consumedProtein,
                carbs: projection.consumedCarbs,
                fat: projection.consumedFat,
                fiber: projection.consumedFiber,
                hydrationML: projection.waterML,
                hydrationGoalML: userProfile.hydrationGoalML,
                hrv: hrv,
                rhr: rhr
            )
        )
    }

}

private struct DashboardMetricCard: View {
    let title: String
    let value: String
    let unit: String
    let subtitle: String
    let status: String
    let color: Color
    let progress: Double?
    let trend: [Double]
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text(title.uppercased())
                        .font(.system(size: 10, weight: .heavy))
                        .tracking(0.5)
                        .foregroundStyle(.biteInkFaint)
                    Spacer()
                    Text(status)
                        .font(.system(size: 10.5, weight: .heavy))
                        .foregroundStyle(color)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(color.opacity(0.12), in: Capsule())
                }

                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(value)
                        .font(.system(size: 27, weight: .heavy, design: .rounded))
                        .foregroundStyle(.biteInk)
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                    Text(unit)
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(.biteInkMuted)
                }

                Text(subtitle)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.biteInkMuted)
                    .lineLimit(1)

                HStack(spacing: 10) {
                    if let progress {
                        ProgressView(value: min(1, max(0, progress)))
                            .tint(color)
                    }
                    if trend.contains(where: { $0 > 0 }) {
                        BiteSparkline(values: trend, goal: nil, color: color, fillArea: false, height: 22)
                            .frame(width: 54, height: 22)
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, minHeight: 154, alignment: .topLeading)
            .background(Color.white, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(Color.black.opacity(0.05), lineWidth: 1)
            }
        }
        .buttonStyle(PressableScaleButtonStyle(pressedScale: 0.98))
    }
}
