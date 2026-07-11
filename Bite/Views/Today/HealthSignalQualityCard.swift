import SwiftUI

struct HealthSignalQualityCard: View {
    let quality: HealthSignalQuality

    private var tint: Color {
        switch quality.level {
        case .strong: return .biteRingRecovery
        case .partial: return .biteCarbs
        case .insufficient, .stale: return .biteInkMuted
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: quality.level == .stale ? "arrow.clockwise" : "waveform.path.ecg")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(tint)
                    .frame(width: 30, height: 30)
                    .background(tint.opacity(0.12), in: Circle())
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text("COACH SIGNAL COVERAGE")
                        .font(.system(size: 9.5, weight: .heavy))
                        .tracking(0.5)
                        .foregroundStyle(.biteInkFaint)
                    Text(quality.title)
                        .font(.system(size: 13, weight: .heavy))
                        .foregroundStyle(.biteInk)
                }
                Spacer()
                Text("\(quality.availableCount)/\(quality.totalCount)")
                    .font(.system(size: 14, weight: .heavy, design: .rounded))
                    .foregroundStyle(tint)
                    .monospacedDigit()
            }

            ProgressView(value: quality.progress)
                .tint(tint)
                .accessibilityHidden(true)

            Text(quality.detail)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.biteInkMuted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .background(Color.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.black.opacity(0.05), lineWidth: 1))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Coach signal coverage")
        .accessibilityValue("\(quality.availableCount) of \(quality.totalCount) signals. \(quality.title). \(quality.detail)")
    }
}
