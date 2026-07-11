import SwiftUI
import SwiftData

struct BiologyView: View {
    @Bindable var router: BiteRouter
    @Query(sort: [SortDescriptor(\Biomarker.takenAt, order: .reverse)])
    private var biomarkers: [Biomarker]

    @Query(sort: [SortDescriptor(\BiologicalAgeSnapshot.computedAt, order: .forward)])
    private var bioAgeHistory: [BiologicalAgeSnapshot]

    @State private var sleepHours: Double?
    @State private var steps: Int = 0
    @State private var healthspanModel = HealthspanTrendModel()
    @State private var unifiedHealth = UnifiedHealthPresentationModel()

    private var phenotypicHistory: [BiologicalAgeSnapshot] {
        let eligible = bioAgeHistory.filter {
            $0.modelId == "levine-clinical-phenoage" && $0.modelVersion == 1
        }
        var latestBySpecimen: [String: BiologicalAgeSnapshot] = [:]
        for snapshot in eligible {
            let key = snapshot.sourceLabReportId ??
                String((snapshot.sourceTakenAt ?? snapshot.computedAt).timeIntervalSince1970)
            if let existing = latestBySpecimen[key], existing.computedAt >= snapshot.computedAt {
                continue
            }
            latestBySpecimen[key] = snapshot
        }
        return latestBySpecimen.values.sorted {
            ($0.sourceTakenAt ?? $0.computedAt) < ($1.sourceTakenAt ?? $1.computedAt)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                BiteTopBar(onBack: nil) { EmptyView() }
                Group {
                    header
                    BiologicalAgeCard(onRefresh: refreshBioAge)
                        .askCoachContext("Explain my clinical Phenotypic Age result, its required inputs, and its limits.")
                    systemsMonitor
                    UnifiedHealthPresentationCard(phase: unifiedHealth.phase, limit: 8, ordering: .physiology) {
                        Task { await unifiedHealth.load(forceRefresh: true) }
                    }
                    .accessibilityIdentifier("biology.unifiedHealth")
                    if phenotypicHistory.count >= 2 {
                        bioAgeTrend
                    }
                    healthspanFoundation
                    if !biomarkers.isEmpty {
                        biomarkerSummaryStrip
                        bioAgeOrbit
                    }
                    Text("BIOMARKERS")
                        .font(.system(size: 12, weight: .bold))
                        .tracking(0.6)
                        .foregroundStyle(.biteInkMuted)
                        .padding(.leading, 4)
                        .padding(.top, 6)
                    if biomarkers.isEmpty {
                        emptyState
                    } else {
                        biomarkerGroups
                    }
                }
                .padding(.horizontal, 20)
            }
        }
        .scrollIndicators(.hidden)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .contentMargins(.bottom, 12, for: .scrollContent)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            async let sleepTask = HealthKitService.shared.fetchLastNightSleepHours()
            async let stepsTask = HealthKitService.shared.fetchTodaySteps()
            let (s, st) = await (sleepTask, stepsTask)
            sleepHours = s
            steps = st
            async let trendLoad: Void = healthspanModel.load()
            async let presentationLoad: Void = unifiedHealth.load()
            _ = await (trendLoad, presentationLoad)
        }
    }

    private var biomarkerSummaryStrip: some View {
        let inRange = biomarkers.filter { $0.status == .inRange }.count
        let flagged = biomarkers.count - inRange
        return HStack(spacing: 10) {
            biologyStat("Tracked", "\(biomarkers.count)", .biteInk)
            biologyStat("In range", "\(inRange)", .biteRingRecovery)
            biologyStat("Flagged", "\(flagged)", flagged == 0 ? .biteRingRecovery : .biteRed)
        }
    }

    private var systemsMonitor: some View {
        let bloodCount = biomarkers.filter { $0.category.localizedCaseInsensitiveContains("blood") || $0.category.localizedCaseInsensitiveContains("cbc") }.count
        let metabolicCount = biomarkers.filter { $0.category.localizedCaseInsensitiveContains("metabolic") || $0.category.localizedCaseInsensitiveContains("lipid") || $0.category.localizedCaseInsensitiveContains("glucose") }.count
        let flagged = biomarkers.filter { $0.status == .high || $0.status == .low }.count

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("HEALTH SYSTEMS")
                        .font(.system(size: 10, weight: .heavy))
                        .tracking(0.6)
                        .foregroundStyle(.biteInkFaint)
                    Text(flagged == 0 ? "No flagged lab drivers" : "\(flagged) lab driver\(flagged == 1 ? "" : "s") to review")
                        .font(.system(size: 16, weight: .heavy))
                        .foregroundStyle(.biteInk)
                }
                Spacer()
                Button {
                    router.openChat(prefill: "Review my health systems from sleep, activity, bloodwork, biomarkers, and recent files.")
                } label: {
                    Text("Review")
                        .font(.system(size: 12, weight: .heavy))
                        .foregroundStyle(.biteInk)
                        .padding(.horizontal, 12)
                        .frame(height: 32)
                        .background(Color.black.opacity(0.05), in: Capsule())
                }
                .buttonStyle(.plain)
            }

            VStack(spacing: 8) {
                BiologySystemRow(icon: "moon.zzz.fill", title: "Sleep", detail: sourceDetail(for: "sleep_core"), status: sourceStatus(for: "sleep_core"), tint: .biteRingSleep)
                BiologySystemRow(icon: "figure.walk", title: "Activity", detail: sourceDetail(for: "steps"), status: sourceStatus(for: "steps"), tint: .biteRingRecovery)
                BiologySystemRow(icon: "drop.fill", title: "Blood", detail: "\(bloodCount) markers indexed", status: bloodCount == 0 ? "Needs labs" : "Tracked", tint: .biteRed)
                BiologySystemRow(icon: "chart.line.uptrend.xyaxis", title: "Metabolic", detail: "\(metabolicCount) markers indexed", status: metabolicCount == 0 ? "Needs labs" : "Tracked", tint: .biteCarbs)
            }
        }
        .padding(16)
        .background(Color.white, in: RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous).stroke(Color.black.opacity(0.04), lineWidth: 1))
        .biteShadow(.raised)
    }

    private func sourceDetail(for metricName: String) -> String {
        guard let metric = unifiedHealth.metric(metricName) else { return "Source selection pending" }
        if metric.isConflict { return "Sources disagree — not combined" }
        return metric.selectedSource?.displayName ?? "No source observation"
    }

    private func sourceStatus(for metricName: String) -> String {
        guard let metric = unifiedHealth.metric(metricName) else { return "Pending" }
        if metric.isConflict { return "Conflict" }
        guard metric.isAvailable else { return "Missing" }
        return metric.freshness == "fresh" ? "Live" : "Stale"
    }

    private func biologyStat(_ label: String, _ value: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label.uppercased())
                .font(.system(size: 9.5, weight: .heavy))
                .foregroundStyle(.biteInkFaint)
            Text(value)
                .font(.system(size: 20, weight: .heavy, design: .rounded))
                .foregroundStyle(color)
                .monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color.white, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).stroke(Color.black.opacity(0.05), lineWidth: 1))
    }

    /// Marquee biomarker orbit. Each marker becomes a tiny indicator at
    /// its evenly-spaced angle, color-coded by status (in-range green,
    /// out-of-range red). Center shows the count of markers tracked.
    /// Uses the biology palette (purple/cosmic) so it stands apart from
    /// nutrition/sleep dials elsewhere.
    private var bioAgeOrbit: some View {
        let unique = Array(biomarkers.prefix(24))
        let indicators: [DialIndicator] = unique.enumerated().map { idx, marker in
            DialIndicator(
                angle: Double(idx) / Double(max(1, unique.count)) * 360.0,
                color: statusColor(marker.status),
                size: 12,
                inset: 12,
                systemImage: nil,
                glow: marker.status != .inRange
            )
        }
        let inRangeCount = biomarkers.filter { $0.status == .inRange }.count

        return OrbitDial(
            theme: .biology,
            arcs: [],
            indicators: indicators
        ) {
            VStack(spacing: 2) {
                Text("\(biomarkers.count)")
                    .font(.system(size: 38, weight: .heavy))
                    .tracking(-1)
                    .foregroundStyle(.white)
                    .monospacedDigit()
                Text("biomarkers")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.7))
                Text("\(inRangeCount) in range")
                    .font(.system(size: 10, weight: .bold))
                    .tracking(0.4)
                    .foregroundStyle(Color(hex: 0x9C7BFF))
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: 280, maxHeight: 280)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .askCoachContext("Walk me through my biomarker panel — anything I should look at?")
    }

    /// 90-day BioAge trend line so the user can see whether their
    /// computed age is trending toward or away from chronological.
    private var bioAgeTrend: some View {
        let cutoff = Calendar.current.date(byAdding: .day, value: -90, to: Date()) ?? Date()
        let filtered = phenotypicHistory.filter { ($0.sourceTakenAt ?? $0.computedAt) >= cutoff }
        let values = filtered.map(\.biologicalAge)
        let chrono = Double(filtered.last?.chronologicalAge ?? 0)
        let delta = values.last.map { chrono - $0 } ?? 0

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("PHENOTYPIC AGE TREND")
                        .font(.system(size: 10, weight: .bold))
                        .tracking(0.4)
                        .foregroundStyle(.biteInkFaint)
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(String(format: "%+.1f yr", delta))
                            .font(.system(size: 22, weight: .heavy))
                            .foregroundStyle(delta >= 0 ? .biteRingRecovery : .biteRed)
                            .monospacedDigit()
                        Text(delta >= 0 ? "lower than chronological" : "higher than chronological")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.biteInkMuted)
                    }
                }
                Spacer()
                BiteSparkline(values: values, goal: chrono, color: delta >= 0 ? .biteRingRecovery : .biteRed, fillArea: true, height: 36)
                    .frame(width: 120)
            }
        }
        .padding(14)
        .background(Color.white, in: RoundedRectangle(cornerRadius: BiteTheme.smallCardCornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: BiteTheme.smallCardCornerRadius, style: .continuous).stroke(Color.black.opacity(0.04), lineWidth: 1))
        .biteShadow(.raised)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Biology")
                .font(.system(size: 30, weight: .heavy))
                .tracking(-1)
                .foregroundStyle(.biteInk)
            Text("Clinical biomarkers and wearable healthspan signals")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.biteInkMuted)
        }
    }

    private func refreshBioAge() {
        router.openChat(prefill: "Check whether my latest lab report contains the complete Levine Phenotypic Age panel. Do not substitute wearable data for missing labs.")
    }

    private var healthspanFoundation: some View {
        HealthspanTrendCard(phase: healthspanModel.phase) {
            Task { await healthspanModel.load() }
        }
        .askCoachContext("Explain my source-attributed Healthspan domain trends, data eligibility, freshness, and limitations. Do not turn them into biological age or pace of aging.")
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: "testtube.2")
                .font(.system(size: 36, weight: .regular))
                .foregroundStyle(.biteRedSoft)
                .padding(20)
                .background(.biteRedTint, in: Circle())
            Text("Upload a lab report")
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(.biteInk)
            Text("Share a PDF of your bloodwork. Bite extracts every biomarker, flags out-of-range values, and builds a clinician-friendly summary.")
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(.biteInkMuted)
                .multilineTextAlignment(.center)
            Button {
                router.openChat(thenPlus: true)
            } label: {
                Text("Upload labs")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 22)
                    .padding(.vertical, 12)
                    .background(.biteRed, in: Capsule())
            }
            .buttonStyle(.plain)
            .padding(.top, 6)
        }
        .padding(28)
        .frame(maxWidth: .infinity)
        .background(Color.white, in: RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous)
                .stroke(Color.black.opacity(0.04), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.04), radius: 12, x: 0, y: 2)
    }

    private var biomarkerGroups: some View {
        let grouped: [String: [Biomarker]] = Dictionary(grouping: biomarkers, by: { $0.category })
        let categories = grouped.keys.sorted()
        return VStack(alignment: .leading, spacing: 14) {
            ForEach(categories, id: \.self) { category in
                BiomarkerCategorySection(
                    title: category,
                    markers: grouped[category] ?? []
                )
            }
        }
    }

    private func statusColor(_ status: BiomarkerStatus) -> Color {
        switch status {
        case .inRange: return .biteRingRecovery
        case .high, .low: return .biteRed
        case .unknown: return .biteInk
        }
    }
}

private struct HealthspanTrendCard: View {
    let phase: HealthspanTrendModel.Phase
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("HEALTHSPAN TREND")
                        .font(.system(size: 10, weight: .heavy))
                        .tracking(0.6)
                        .foregroundStyle(.biteInkFaint)
                    Text(title)
                        .font(.system(size: 17, weight: .heavy))
                        .foregroundStyle(.biteInk)
                }
                Spacer()
                if case .loading = phase {
                    ProgressView().controlSize(.small)
                } else {
                    Button(action: retry) {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(.biteRingRecovery)
                            .frame(width: 36, height: 36)
                            .background(.biteRingRecovery.opacity(0.12), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Refresh Healthspan trend")
                }
            }

            switch phase {
            case .idle, .loading:
                Text("Checking source continuity, freshness, and baseline coverage…")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(.biteInkMuted)
                ProgressView().tint(.biteRingRecovery)
            case .unavailable(let message):
                Text(message)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(.biteInkMuted)
                Text("No score was estimated.")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(.biteInkFaint)
            case .loaded(let result):
                loadedContent(result)
            }
        }
        .padding(16)
        .background(Color.white, in: RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous).stroke(Color.black.opacity(0.04), lineWidth: 1))
        .biteShadow(.raised)
    }

    private var title: String {
        switch phase {
        case .idle, .loading: return "Checking eligibility"
        case .unavailable: return "Temporarily unavailable"
        case .loaded(let result):
            let eligible = result.domains.filter { $0.state == "early" || $0.state == "established" }.count
            return eligible == 0 ? "Building your baseline" : "\(eligible) domain\(eligible == 1 ? "" : "s") with trends"
        }
    }

    @ViewBuilder
    private func loadedContent(_ result: HealthspanTrendEligibilityDTO) -> some View {
        Text("Domain trends compare your own recent baseline. They are not a diagnosis, clinical confidence score, biological age, or pace of aging.")
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(.biteInkMuted)

        VStack(spacing: 8) {
            ForEach(result.domains) { domain in
                HealthspanDomainRow(domain: domain)
            }
        }

        HStack {
            Label("\(result.evidence.dailyFactCount) daily facts", systemImage: "calendar")
            Spacer()
            Text("Updated \(result.asOfDate.formatted(.relative(presentation: .named)))")
        }
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(.biteInkFaint)
    }
}

private struct HealthspanDomainRow: View {
    let domain: HealthspanTrendEligibilityDTO.Domain

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 31, height: 31)
                .background(tint.opacity(0.11), in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(label)
                        .font(.system(size: 13, weight: .heavy))
                        .foregroundStyle(.biteInk)
                    if domain.staleWarning {
                        Image(systemName: "clock.badge.exclamationmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(.orange)
                            .accessibilityLabel("Data may be stale")
                    }
                }
                Text(detail)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(.biteInkMuted)
                    .lineLimit(2)
            }
            Spacer(minLength: 8)
            Text(status)
                .font(.system(size: 10.5, weight: .heavy))
                .foregroundStyle(tint)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(tint.opacity(0.10), in: Capsule())
        }
        .padding(10)
        .background(Color.black.opacity(0.03), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private var label: String {
        switch domain.domain {
        case "cardiorespiratory": return "Cardio"
        case "autonomic": return "Autonomic"
        default: return domain.domain.capitalized
        }
    }

    private var icon: String {
        switch domain.domain {
        case "cardiorespiratory": return "heart.fill"
        case "activity": return "figure.walk"
        case "sleep": return "moon.zzz.fill"
        case "autonomic": return "waveform.path.ecg"
        default: return "scalemass.fill"
        }
    }

    private var tint: Color {
        if domain.sourceSelectionRequired || domain.staleSuppressed { return .orange }
        if domain.state == "early" || domain.state == "established" { return .biteRingRecovery }
        return .biteInkFaint
    }

    private var status: String {
        if domain.sourceSelectionRequired { return "Choose source" }
        if domain.staleSuppressed { return "Stale" }
        switch domain.state {
        case "established": return "Established"
        case "early": return "Early"
        default: return "More data"
        }
    }

    private var detail: String {
        if domain.sourceSelectionRequired { return "Multiple calibrated sources cannot be mixed" }
        if domain.staleSuppressed { return "Trend hidden because the latest data is over 72 hours old" }
        guard let basis = domain.basis else { return "No continuous source-specific baseline yet" }
        let source = [basis.provider, basis.deviceModel].compactMap { $0 }.joined(separator: " · ")
        guard let trend = domain.trend else {
            return source.isEmpty ? "\(basis.daysWithData) valid days" : "\(basis.daysWithData) days · \(source)"
        }
        let change = trend.medianChange.formatted(.number.precision(.fractionLength(0...2)).sign(strategy: .always()))
        let prefix = source.isEmpty ? "" : "\(source) · "
        return "\(prefix)median \(change) \(basis.unit); direction is not clinical interpretation"
    }
}

private struct BiomarkerCategorySection: View {
    let title: String
    let markers: [Biomarker]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title.uppercased())
                .font(.system(size: 12, weight: .bold))
                .tracking(0.6)
                .foregroundStyle(.biteInkMuted)
                .padding(.leading, 4)
            VStack(spacing: 8) {
                ForEach(markers) { BiomarkerRow(marker: $0) }
            }
        }
    }
}

private struct BiologySystemRow: View {
    let icon: String
    let title: String
    let detail: String
    let status: String
    let tint: Color

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 32, height: 32)
                .background(tint.opacity(0.12), in: Circle())
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 13, weight: .heavy))
                    .foregroundStyle(.biteInk)
                Text(detail)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.biteInkMuted)
                    .lineLimit(1)
            }
            Spacer()
            Text(status)
                .font(.system(size: 10.5, weight: .heavy))
                .foregroundStyle(tint)
                .padding(.horizontal, 8)
                .frame(height: 24)
                .background(tint.opacity(0.10), in: Capsule())
        }
        .padding(10)
        .background(Color.black.opacity(0.03), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct BiomarkerRow: View {
    let marker: Biomarker

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(marker.name)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.biteInk)
                if let lo = marker.refLow, let hi = marker.refHigh {
                    Text("Reference: \(Int(lo))–\(Int(hi)) \(marker.unit)")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.biteInkFaint)
                }
            }
            Spacer()
            HStack(spacing: 2) {
                Text(String(format: "%.1f", marker.value))
                    .font(.system(size: 16, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(statusColor)
                Text(marker.unit)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.biteInkFaint)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(Color.black.opacity(0.04), lineWidth: 1)
        )
    }

    private var statusColor: Color {
        switch marker.status {
        case .inRange: return .biteRingRecovery
        case .high, .low: return .biteRed
        case .unknown: return .biteInk
        }
    }

    private func statusColor(_ status: BiomarkerStatus) -> Color {
        switch status {
        case .inRange: return .biteRingRecovery
        case .high, .low: return .biteRed
        case .unknown: return .biteInk
        }
    }
}
