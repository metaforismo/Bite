import SwiftUI

struct UnifiedHealthPresentationCard: View {
    let phase: UnifiedHealthPresentationModel.Phase
    var limit = 4
    var ordering: UnifiedHealthMetricOrdering = .server
    var retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Health signals", systemImage: "waveform.path.ecg")
                    .font(.headline)
                Spacer()
                if case .loaded(let presentation) = phase {
                    Text(presentation.sourcePreference.mode == "explicit" ? "Preferred source" : "Best source")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }

            content
        }
        .padding(16)
        .background(Color.white, in: RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: BiteTheme.cardCornerRadius, style: .continuous).stroke(Color.black.opacity(0.05)))
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private var content: some View {
        switch phase {
        case .idle, .loading:
            HStack(spacing: 10) {
                ProgressView()
                Text("Selecting source-attributed health data…")
                    .foregroundStyle(.secondary)
            }
            .accessibilityLabel("Loading health signals")
        case .unavailable(let message):
            VStack(alignment: .leading, spacing: 8) {
                Text(message).font(.subheadline).foregroundStyle(.secondary)
                Button("Try again", action: retry).font(.subheadline.weight(.semibold))
            }
        case .loaded(let presentation):
            let metrics = Array(ordering.apply(to: presentation.metrics).prefix(limit))
            if metrics.isEmpty {
                Text("No supported health signals are available yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(metrics) { metric in
                    metricRow(metric)
                    if metric.id != metrics.last?.id { Divider() }
                }
            }
        }
    }

    private func metricRow(_ metric: UnifiedHealthMetricDTO) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(Self.metricName(metric.metric))
                    .font(.subheadline.weight(.semibold))
                Text(detail(metric))
                    .font(.caption)
                    .foregroundStyle(metric.isConflict ? Color.biteWarning : .secondary)
            }
            Spacer(minLength: 8)
            Text(metric.valueText)
                .font(.body.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(metric.isAvailable ? Color.biteInk : .secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func detail(_ metric: UnifiedHealthMetricDTO) -> String {
        if metric.isConflict { return "Sources disagree — not combined" }
        if !metric.isAvailable { return Self.missingCopy(metric.missingReason) }
        let source = metric.selectedSource?.displayName ?? "Source unavailable"
        if metric.hasResolvedSourceDisagreement {
            return "\(source) · preferred source selected; sources disagree"
        }
        var facts = [source]
        if let context = Self.contextName(metric.selectedSource?.physiologicalContext) {
            facts.append(context)
        }
        if let protocolName = Self.protocolName(metric.selectedSource?.measurementProtocol) {
            facts.append(protocolName)
        }
        if let quality = Self.qualityName(metric.selectedSource?.qualityFlags) {
            facts.append(quality)
        }
        switch metric.freshness {
        case "stale": facts.append("stale")
        case "fresh": break
        default: facts.append("freshness unknown")
        }
        return facts.joined(separator: " · ")
    }

    private static func contextName(_ raw: String?) -> String? {
        switch raw {
        case "sleep": return "during sleep"
        case "deep_sleep": return "during deep sleep"
        case "rest": return "at rest"
        case "workout": return "during workout"
        case "daily": return "daily summary"
        case "awake": return "while awake"
        case "mixed": return "mixed context"
        default: return nil
        }
    }

    private static func protocolName(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        if raw.contains("skin_temperature_minus_30d_median_baseline") { return "vs 30-day baseline" }
        if raw.contains("sleep_spo2_average") { return "sleep average" }
        if raw.contains("sleep_respiratory_rate") { return "sleep estimate" }
        if raw.contains("daily_vo2_max") { return "daily estimate" }
        if raw.contains("run_vo2_max") { return "run estimate" }
        if raw.hasPrefix("apple_basal_body_temperature") { return "basal measurement" }
        if raw.hasPrefix("apple_body_temperature") { return "body measurement" }
        if raw.hasPrefix("google_core_body_temperature") { return "body measurement" }
        if raw.contains("rmssd") { return "RMSSD protocol" }
        if raw.contains("sdnn") { return "SDNN protocol" }
        return nil
    }

    private static func qualityName(_ flags: [String]?) -> String? {
        guard let flags, !flags.isEmpty else { return nil }
        if flags.contains("off_wrist") { return "off-wrist interval" }
        if flags.contains("partial_coverage") { return "partial coverage" }
        if flags.contains("manual_entry") { return "manual entry" }
        if flags.contains("provider_estimated") { return "provider estimate" }
        return "quality note"
    }

    private static func metricName(_ raw: String) -> String {
        let known = [
            "sleep_core": "Core sleep", "sleep_deep": "Deep sleep", "sleep_rem": "REM sleep", "sleep_awake": "Awake",
            "steps": "Steps", "resting_heart_rate": "Resting heart rate", "heart_rate": "Heart rate",
            "hrv_sdnn": "HRV (SDNN)", "hrv_rmssd": "HRV (RMSSD)", "active_energy": "Active energy",
            "respiratory_rate": "Respiratory rate", "spo2": "Blood oxygen", "skin_temperature_delta": "Skin temperature change",
            "core_body_temperature": "Body temperature",
            "body_temperature": "Body temperature", "basal_body_temperature": "Basal body temperature",
            "vo2_max": "VO₂ max", "workout_duration": "Workout duration", "weight": "Weight", "body_fat": "Body fat"
        ]
        return known[raw] ?? raw.replacingOccurrences(of: "_", with: " ").capitalized
    }

    private static func missingCopy(_ reason: String?) -> String {
        switch reason {
        case "no_observations": return "No source observations"
        case "source_conflict": return "Source selection needed"
        default: return "Not available"
        }
    }
}
