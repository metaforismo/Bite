import SwiftUI
import SwiftData

/// Opened from the Sleep ring on Today. Shows last night's sleep, the
/// configured wake alarm (if any), and a CTA to open the wake-alarm sheet.
struct SleepDetailView: View {
    @Bindable var router: BiteRouter

    @Query(sort: [SortDescriptor(\SDSmartAlarm.createdAt, order: .reverse)])
    private var alarms: [SDSmartAlarm]

    let lastNightSleepHours: Double?
    let sleepTargetHours: Double

    @State private var bedtime: Date?
    @State private var wakeTime: Date?

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ZStack {
                LinearGradient(
                    colors: [Color(hex: 0x15172A), Color(hex: 0x252A4A), Color(hex: 0x0E1020)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                .ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 16) {
                        sleepHero
                        sleepStats
                        durationNote
                        smartAlarmRow
                        Spacer(minLength: 12)
                    }
                    .padding(.horizontal, 18)
                    .padding(.top, 18)
                    .padding(.bottom, 28)
                }
            }
            .navigationTitle("")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .font(.system(size: 15, weight: .heavy))
                        .foregroundStyle(.white)
                }
            }
            .task {
                if let interval = await HealthKitService.shared.fetchLastNightSleepInterval() {
                    bedtime = interval.start
                    wakeTime = interval.end
                }
            }
        }
    }

    private var sleepHero: some View {
        VStack(spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Sleep")
                        .font(.system(size: 28, weight: .heavy))
                        .foregroundStyle(.white)
                    Text(Date(), format: .dateTime.weekday(.wide).month().day())
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.62))
                }
                Spacer()
                Image(systemName: "moon.stars.fill")
                    .font(.system(size: 20, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(Color.white.opacity(0.12), in: Circle())
            }

            SleepScoreHero(score: sleepScore, label: "of \(targetLabel) target")

            HStack(spacing: 10) {
                SleepHeroChip(title: "Time asleep", value: lastNightSleepHours.map { String(format: "%.1f h", $0) } ?? "No data")
                SleepHeroChip(title: "Sleep debt", value: sleepDebtLabel)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).stroke(Color.white.opacity(0.12), lineWidth: 1))
    }

    private var sleepStats: some View {
        HStack(spacing: 10) {
            SleepMetricTile(title: "Efficiency", value: "—", delta: "Not measured", tint: .biteRingSleep)
            SleepMetricTile(title: "Consistency", value: "—", delta: "Not measured", tint: .biteHydration)
            SleepMetricTile(title: "Duration", value: qualityLabel, delta: "Based on \(targetLabel) target", tint: .biteRingRecovery)
        }
    }

    private var durationNote: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("SLEEP DURATION NOTE")
                    .font(.system(size: 11, weight: .heavy))
                    .tracking(0.7)
                    .foregroundStyle(.white.opacity(0.54))
                Spacer()
                Image(systemName: "sparkles")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.white.opacity(0.7))
            }
            Text(durationNoteText)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white.opacity(0.86))
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                SleepInsightPill(title: "Bedtime", value: bedtime.map { $0.formatted(date: .omitted, time: .shortened) } ?? "—")
                SleepInsightPill(title: "Wake", value: wakeTime.map { $0.formatted(date: .omitted, time: .shortened) } ?? alarms.first?.formattedWakeTime ?? "—")
                SleepInsightPill(title: "Latency", value: "—")
            }
        }
        .padding(16)
        .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Color.white.opacity(0.10), lineWidth: 1))
    }

    private var smartAlarmRow: some View {
        Button {
            dismiss()
            router.openModal(.smartAlarm)
        } label: {
            HStack(spacing: 14) {
                Image(systemName: "moon.zzz.fill")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(Circle().fill(Color.white.opacity(0.12)))
                VStack(alignment: .leading, spacing: 3) {
                    Text("Wake alarm")
                        .font(.system(size: 15, weight: .heavy))
                        .foregroundStyle(.white)
                    Text(smartAlarmSubtitle)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.white.opacity(0.62))
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 14, weight: .heavy))
                    .foregroundStyle(.white.opacity(0.42))
            }
            .padding(14)
            .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Color.white.opacity(0.10), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var assessment: SleepDurationAssessment {
        SleepDurationAssessment(hours: lastNightSleepHours, targetHours: sleepTargetHours)
    }

    private var targetLabel: String { assessment.targetLabel }

    private var sleepScore: Int? { assessment.completionPercent }

    private var qualityLabel: String { assessment.durationLabel }

    private var sleepDebtLabel: String { assessment.debtLabel }

    private var durationNoteText: String { assessment.note }

    private var smartAlarmSubtitle: String {
        if let alarm = alarms.first {
            return "Scheduled for \(alarm.formattedWakeTime)"
        }
        return "Schedule one notification at your wake time"
    }
}

private struct SleepScoreHero: View {
    let score: Int?
    let label: String

    var body: some View {
        ZStack {
            Circle()
                .stroke(Color.white.opacity(0.10), lineWidth: 16)
                .frame(width: 156, height: 156)
            Circle()
                .trim(from: 0, to: CGFloat(score ?? 0) / 100)
                .stroke(
                    AngularGradient(colors: [.biteRingSleep, .biteHydration, .biteRingSleep], center: .center),
                    style: StrokeStyle(lineWidth: 16, lineCap: .round)
                )
                .rotationEffect(.degrees(-90))
                .frame(width: 156, height: 156)
            VStack(spacing: 4) {
                Text(score.map { "\($0)%" } ?? "—")
                    .font(.system(size: 34, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
                    .monospacedDigit()
                Text(label)
                    .font(.system(size: 12, weight: .heavy))
                    .foregroundStyle(.white.opacity(0.62))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }
}

private struct SleepHeroChip: View {
    let title: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title.uppercased())
                .font(.system(size: 9, weight: .heavy))
                .tracking(0.5)
                .foregroundStyle(.white.opacity(0.48))
            Text(value)
                .font(.system(size: 15, weight: .heavy, design: .rounded))
                .foregroundStyle(.white)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct SleepMetricTile: View {
    let title: String
    let value: String
    let delta: String
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: "chart.line.uptrend.xyaxis")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 24, height: 24)
                .background(tint.opacity(0.16), in: Circle())
            Text(value)
                .font(.system(size: 17, weight: .heavy, design: .rounded))
                .foregroundStyle(.white)
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 10.5, weight: .heavy))
                    .foregroundStyle(.white.opacity(0.72))
                    .lineLimit(1)
                Text(delta)
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.44))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1))
    }
}

private struct SleepInsightPill: View {
    let title: String
    let value: String

    var body: some View {
        VStack(spacing: 2) {
            Text(title.uppercased())
                .font(.system(size: 8.5, weight: .heavy))
                .tracking(0.4)
                .foregroundStyle(.white.opacity(0.42))
            Text(value)
                .font(.system(size: 11.5, weight: .heavy, design: .rounded))
                .foregroundStyle(.white.opacity(0.86))
                .lineLimit(1)
                .minimumScaleFactor(0.78)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 9)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
