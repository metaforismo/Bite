import SwiftUI

struct UnifiedHealthPresentationCard: View {
    let phase: UnifiedHealthPresentationModel.Phase
    var limit = 4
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
            let metrics = Array(presentation.metrics.prefix(limit))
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
        switch metric.freshness {
        case "fresh": return source
        case "stale": return "\(source) · stale"
        default: return "\(source) · freshness unknown"
        }
    }

    private static func metricName(_ raw: String) -> String {
        let known = [
            "sleep_core": "Core sleep", "sleep_deep": "Deep sleep", "sleep_rem": "REM sleep", "sleep_awake": "Awake",
            "steps": "Steps", "resting_heart_rate": "Resting heart rate", "heart_rate": "Heart rate",
            "hrv_sdnn": "HRV (SDNN)", "hrv_rmssd": "HRV (RMSSD)", "active_energy": "Active energy",
            "respiratory_rate": "Respiratory rate", "spo2": "Blood oxygen", "skin_temperature_delta": "Skin temperature change",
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
