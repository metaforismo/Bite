import SwiftUI

struct JournalTagsIntroView: View {
    let onContinue: () -> Void

    var body: some View {
        OnboardingScaffold(
            iconImageName: "Charts",
            iconColor: .biteOrange,
            title: "See what's driving you",
            subtitle: "Bite can compare habits like late meals, alcohol, and stress with your own health trends after enough real observations are available.",
            secondaryActionTitle: "Skip",
            secondaryAction: onContinue
        ) {
            VStack(spacing: 10) {
                tagRow(emoji: "🌙", label: "Late meal", detail: "Compare with sleep")
                tagRow(emoji: "🥗", label: "Meal quality", detail: "Compare with energy")
                tagRow(emoji: "🍷", label: "Alcohol", detail: "Compare with recovery")
                tagRow(emoji: "🚶‍♂️", label: "Daily activity", detail: "Compare over time")
            }
        } primaryAction: { onContinue() }
    }

    private func tagRow(emoji: String, label: String, detail: String) -> some View {
        HStack(spacing: 12) {
            Text(emoji)
                .font(.system(size: 22))
                .frame(width: 36, height: 36)
                .background {
                    Circle().fill(Color.white.opacity(0.78))
                }

            Text(label)
                .font(.system(size: 14, weight: .heavy))
                .foregroundStyle(.biteInk)

            Spacer()

            Text(detail)
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(.biteInkMuted)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background {
                    Capsule().fill(Color.black.opacity(0.04))
                }
        }
        .padding(12)
        .background {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.white.opacity(0.5))
        }
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.black.opacity(0.05), lineWidth: 1)
        }
    }
}

#Preview {
    ZStack {
        BiteGradientBackground(style: .today)
        JournalTagsIntroView(onContinue: {})
    }
}
