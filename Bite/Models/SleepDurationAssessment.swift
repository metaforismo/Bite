import Foundation

nonisolated struct SleepDurationAssessment: Equatable, Sendable {
    let hours: Double?
    let targetHours: Double

    init(hours: Double?, targetHours: Double) {
        self.hours = hours
        self.targetHours = max(1, targetHours)
    }

    var targetLabel: String {
        let value = targetHours.rounded() == targetHours
            ? String(Int(targetHours))
            : String(format: "%.1f", targetHours)
        return "\(value) h"
    }

    var completionPercent: Int? {
        guard let hours else { return nil }
        return Int(min(100, max(0, (hours / targetHours) * 100)).rounded())
    }

    var durationLabel: String {
        guard let hours else { return "No data" }
        if hours >= targetHours - 0.5 { return "On target" }
        if hours >= targetHours - 1.5 { return "Near target" }
        return "Short"
    }

    var debtLabel: String {
        guard let hours else { return "—" }
        let minutes = Int((max(0, targetHours - hours) * 60).rounded())
        return minutes == 0 ? "0 min" : "\(minutes) min"
    }

    var note: String {
        guard let hours else {
            return "Connect Apple Health or Google Health to show measured sleep duration here."
        }
        if hours >= targetHours - 0.5 {
            return "You were close to your \(targetLabel) duration target. This alone does not measure recovery or sleep quality."
        }
        if hours >= targetHours - 1.5 {
            return "You were below your \(targetLabel) duration target. Sleep duration alone cannot determine recovery or training readiness."
        }
        return "Your recorded sleep duration was well below the \(targetLabel) target. Bite does not infer physiological recovery from duration alone."
    }
}
