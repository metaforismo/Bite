import SwiftUI
import SwiftData

/// Published clinical Phenotypic Age. Legacy heuristic snapshots are ignored.
struct BiologicalAgeCard: View {
    @Query(sort: [SortDescriptor(\BiologicalAgeSnapshot.computedAt, order: .reverse)])
    private var snapshots: [BiologicalAgeSnapshot]

    let onRefresh: () -> Void

    private var latest: BiologicalAgeSnapshot? {
        snapshots.first {
            $0.modelId == "levine-clinical-phenoage" && $0.modelVersion == 1
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            header
            if let latest {
                HStack(alignment: .center, spacing: 18) {
                    bigNumeral(latest)
                    Spacer()
                    InputCoverageRing()
                        .frame(width: 82, height: 82)
                }
                deltaLine(latest)
            } else {
                emptyState
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .stroke(Color.black.opacity(0.04), lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.04), radius: 12, x: 0, y: 2)
    }

    private var header: some View {
        HStack {
            Image(systemName: "person.crop.circle.badge.clock")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(.biteRedSoft)
            Text("PHENOTYPIC AGE")
                .font(.system(size: 12, weight: .bold))
                .tracking(0.6)
                .foregroundStyle(.biteInkMuted)
            Spacer()
            Button(action: onRefresh) {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 13, weight: .heavy))
                    .foregroundStyle(.biteInkMuted)
                    .frame(width: 28, height: 28)
                    .background(Circle().fill(Color.black.opacity(0.05)))
            }
            .buttonStyle(.plain)
        }
    }

    private func bigNumeral(_ s: BiologicalAgeSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Phenotypic age")
                .font(.system(size: 12, weight: .heavy))
                .foregroundStyle(.biteInkFaint)
                .textCase(.uppercase)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(String(format: "%.1f", s.biologicalAge))
                .font(.system(size: 48, weight: .heavy, design: .rounded))
                .foregroundStyle(.biteInk)
            Text("years")
                .font(.system(size: 14, weight: .heavy))
                .foregroundStyle(.biteInkMuted)
            }
        }
    }

    private func deltaLine(_ s: BiologicalAgeSnapshot) -> some View {
        let delta = s.deltaYears
        let isYounger = delta > 0
        let color: Color = isYounger ? .biteRingRecovery : .biteRed
        let label = isYounger
            ? String(format: "%.1f years younger", abs(delta))
            : String(format: "%.1f years older", abs(delta))
        return HStack(spacing: 6) {
            Image(systemName: isYounger ? "arrow.down.right" : "arrow.up.right")
                .font(.system(size: 11, weight: .heavy))
            Text(label)
                .font(.system(size: 13, weight: .heavy))
            Text("vs. chronological")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.biteInkMuted)
        }
        .foregroundStyle(color)
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Estimate not ready")
                .font(.system(size: 17, weight: .heavy))
                .foregroundStyle(.biteInk)
            Text("Requires your age and all nine Levine PhenoAge biomarkers from the same lab report. Wearable data is not substituted for missing bloodwork.")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(.biteInkMuted)
        }
    }

}

private struct InputCoverageRing: View {
    var body: some View {
        ZStack {
            Circle()
                .stroke(Color.black.opacity(0.06), lineWidth: 8)
            Circle()
                .trim(from: 0, to: 1)
                .stroke(Color.biteRingRecovery, style: StrokeStyle(lineWidth: 8, lineCap: .round))
                .rotationEffect(.degrees(-90))
            VStack(spacing: 0) {
                Text("9/9")
                    .font(.system(size: 18, weight: .heavy, design: .rounded))
                    .foregroundStyle(.biteInk)
                Text("inputs")
                    .font(.system(size: 9.5, weight: .heavy))
                    .foregroundStyle(.biteInkFaint)
            }
        }
    }
}
