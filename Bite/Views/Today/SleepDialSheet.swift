import SwiftUI

/// A measured sleep summary. This view deliberately avoids presenting a
/// generated bedtime, wake time, or sleep need as if it came from a sensor.
struct SleepDialSheet: View {
    @Bindable var router: BiteRouter

    @State private var lastNightHours: Double?
    @State private var isLoading = true

    private let healthKit = HealthKitService.shared

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [Color(hex: 0x10172E), Color(hex: 0x070B1A)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()

            VStack(spacing: 24) {
                handle
                header
                Spacer(minLength: 8)
                summary
                explanation
                Spacer()
            }
            .padding(.bottom, 28)
        }
        .task { await loadMeasuredSleep() }
    }

    private var handle: some View {
        Capsule()
            .fill(Color.white.opacity(0.18))
            .frame(width: 36, height: 4)
            .padding(.top, 8)
    }

    private var header: some View {
        HStack {
            Button { router.closeModal() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(Color.white.opacity(0.10), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close sleep summary")

            Spacer()
            Text("Sleep")
                .font(.system(size: 17, weight: .heavy))
                .foregroundStyle(.white)
            Spacer()

            Button { router.openModal(.smartAlarm) } label: {
                Image(systemName: "alarm.fill")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(Color.white.opacity(0.10), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open wake alarm")
        }
        .padding(.horizontal, 18)
    }

    @ViewBuilder
    private var summary: some View {
        if isLoading {
            ProgressView("Reading sleep data")
                .tint(.white)
                .foregroundStyle(.white.opacity(0.72))
                .frame(maxWidth: .infinity, minHeight: 280)
        } else {
            ZStack {
                Circle()
                    .stroke(Color.white.opacity(0.10), lineWidth: 14)
                Circle()
                    .fill(Color(hex: 0x6B8FE5).opacity(0.14))
                    .padding(24)
                VStack(spacing: 8) {
                    Image(systemName: "moon.stars.fill")
                        .font(.system(size: 27, weight: .semibold))
                        .foregroundStyle(Color(hex: 0x9DB1FF))
                        .accessibilityHidden(true)
                    Text(durationText)
                        .font(.system(size: 42, weight: .heavy, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(.white)
                    Text(lastNightHours == nil ? "No measured sleep" : "Measured last night")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.58))
                }
            }
            .frame(width: 280, height: 280)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(accessibilitySummary)
        }
    }

    private var explanation: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(lastNightHours == nil ? "Sleep data unavailable" : "Duration, not recovery")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(.white)
            Text(lastNightHours == nil
                 ? "Connect Apple Health and allow sleep access to show measured sleep here."
                 : "This duration comes from Apple Health. Duration alone does not measure sleep quality, physiological recovery, or readiness.")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(.white.opacity(0.58))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(.horizontal, 18)
    }

    private var durationText: String {
        guard let lastNightHours else { return "—" }
        let minutes = max(0, Int((lastNightHours * 60).rounded()))
        return "\(minutes / 60)h \(minutes % 60)m"
    }

    private var accessibilitySummary: String {
        guard lastNightHours != nil else { return "No measured sleep available" }
        return "Measured sleep last night, \(durationText)"
    }

    private func loadMeasuredSleep() async {
        let snapshot = await healthKit.snapshot()
        guard !Task.isCancelled else { return }
        lastNightHours = snapshot.sleepHours
        isLoading = false
    }
}
