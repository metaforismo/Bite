import Foundation

/// Describes whether Bite has enough recent signals to contextualize coaching.
/// This is deliberately data-coverage confidence, not diagnostic confidence.
nonisolated struct HealthSignalQuality: Equatable, Sendable {
    enum Level: String, Equatable, Sendable {
        case strong
        case partial
        case insufficient
        case stale
    }

    let level: Level
    let availableCount: Int
    let totalCount: Int
    let missingLabels: [String]
    let checkedAt: Date

    var progress: Double {
        guard totalCount > 0 else { return 0 }
        return Double(availableCount) / Double(totalCount)
    }

    var title: String {
        switch level {
        case .strong: return "Strong signal coverage"
        case .partial: return "Partial signal coverage"
        case .insufficient: return "More health data needed"
        case .stale: return "Snapshot needs refresh"
        }
    }

    var detail: String {
        if level == .stale {
            return "The last snapshot check is too old for today's coaching context."
        }
        if missingLabels.isEmpty {
            return "All core coaching signals are available. This does not measure clinical accuracy."
        }
        return "Missing: \(missingLabels.joined(separator: ", "))."
    }

    init(snapshot: HealthSnapshot, now: Date = Date(), staleAfter: TimeInterval = 6 * 60 * 60) {
        let fields: [(String, Bool)] = [
            ("HRV", snapshot.hrv != nil),
            ("resting heart rate", snapshot.rhr != nil),
            ("sleep", snapshot.sleepHours != nil),
            ("steps", snapshot.steps != nil),
            ("active energy", snapshot.activeEnergyKcal != nil),
        ]
        let availableCount = fields.filter(\.1).count
        let missingLabels = fields.compactMap { $0.1 ? nil : $0.0 }
        let age = max(0, now.timeIntervalSince(snapshot.capturedAt))

        self.availableCount = availableCount
        self.totalCount = fields.count
        self.missingLabels = missingLabels
        self.checkedAt = snapshot.capturedAt
        if age > staleAfter {
            self.level = .stale
        } else if availableCount >= 4 {
            self.level = .strong
        } else if availableCount >= 2 {
            self.level = .partial
        } else {
            self.level = .insufficient
        }
    }
}
