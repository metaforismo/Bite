import Testing
@testable import Bite

struct SleepDurationAssessmentTests {
    @Test func usesTheUsersConfiguredTarget() {
        let sixHourTarget = SleepDurationAssessment(hours: 6, targetHours: 6)
        let nineHourTarget = SleepDurationAssessment(hours: 6, targetHours: 9)

        #expect(sixHourTarget.completionPercent == 100)
        #expect(sixHourTarget.durationLabel == "On target")
        #expect(sixHourTarget.debtLabel == "0 min")
        #expect(nineHourTarget.completionPercent == 67)
        #expect(nineHourTarget.durationLabel == "Short")
        #expect(nineHourTarget.debtLabel == "180 min")
    }

    @Test func missingSleepRemainsUnavailable() {
        let assessment = SleepDurationAssessment(hours: nil, targetHours: 8)

        #expect(assessment.completionPercent == nil)
        #expect(assessment.durationLabel == "No data")
        #expect(assessment.debtLabel == "—")
        #expect(assessment.note.contains("measured sleep duration"))
    }

    @Test func durationNeverClaimsRecovery() {
        let assessment = SleepDurationAssessment(hours: 8, targetHours: 8)

        #expect(assessment.note.contains("does not measure recovery"))
    }
}
