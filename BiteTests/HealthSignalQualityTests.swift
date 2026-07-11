import Foundation
import Testing
@testable import Bite

struct HealthSignalQualityTests {
    @Test func strongCoverageRequiresFourCoreSignals() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let snapshot = HealthSnapshot(
            hrv: 54,
            rhr: 52,
            sleepHours: 7.4,
            steps: 6_000,
            capturedAt: now
        )

        let quality = HealthSignalQuality(snapshot: snapshot, now: now)

        #expect(quality.level == .strong)
        #expect(quality.availableCount == 4)
        #expect(quality.totalCount == 5)
        #expect(quality.missingLabels == ["active energy"])
        #expect(quality.progress == 0.8)
    }

    @Test func coverageNeverClaimsClinicalAccuracy() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let snapshot = HealthSnapshot(hrv: 40, rhr: 60, capturedAt: now)

        let quality = HealthSignalQuality(snapshot: snapshot, now: now)

        #expect(quality.level == .partial)
        #expect(quality.detail.contains("Missing:"))
        #expect(!quality.detail.localizedCaseInsensitiveContains("accurate"))
    }

    @Test func oldCheckIsStaleRegardlessOfCoverage() {
        let checkedAt = Date(timeIntervalSince1970: 1_800_000_000)
        let now = checkedAt.addingTimeInterval(6 * 60 * 60 + 1)
        let snapshot = HealthSnapshot(
            hrv: 54,
            rhr: 52,
            sleepHours: 7.4,
            steps: 6_000,
            activeEnergyKcal: 420,
            capturedAt: checkedAt
        )

        let quality = HealthSignalQuality(snapshot: snapshot, now: now)

        #expect(quality.level == .stale)
        #expect(quality.availableCount == 5)
    }

    @Test func explicitZeroActivityIsAvailableNotMissing() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let snapshot = HealthSnapshot(steps: 0, activeEnergyKcal: 0, capturedAt: now)

        let quality = HealthSignalQuality(snapshot: snapshot, now: now)

        #expect(quality.level == .partial)
        #expect(quality.availableCount == 2)
        #expect(!quality.missingLabels.contains("steps"))
        #expect(!quality.missingLabels.contains("active energy"))
    }

    @Test func widgetSnapshotDecodesLegacyRecoveryAndMissingRecovery() throws {
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let base: [String: Any] = [
            "refreshedAt": date.timeIntervalSinceReferenceDate,
            "nutritionPercent": 0.5,
            "sleepPercent": 0.8,
            "consumedCalories": 1_000,
            "calorieGoal": 2_000,
            "protein": 80,
            "carbs": 120,
            "fat": 40,
            "fiber": 20,
            "hydrationML": 1_500,
            "hydrationGoalML": 2_500,
        ]
        var legacy = base
        legacy["recoveryPercent"] = 0.72

        let legacyData = try JSONSerialization.data(withJSONObject: legacy)
        let legacySnapshot = try JSONDecoder().decode(BiteWidgetSnapshot.self, from: legacyData)
        #expect(legacySnapshot.recoveryPercent == 0.72)

        let missingData = try JSONSerialization.data(withJSONObject: base)
        let missingSnapshot = try JSONDecoder().decode(BiteWidgetSnapshot.self, from: missingData)
        #expect(missingSnapshot.recoveryPercent == nil)
    }
}
