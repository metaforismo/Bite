import Foundation
import SwiftData

/// Owns the application-wide `ModelContainer` for SwiftData.
@MainActor
enum BiteModelContainer {
    static private(set) var startupErrorDescription: String?
    /// Single source of truth for every local user-owned model. Privacy wipes
    /// consume this same list, so adding a model cannot silently omit it.
    static let userDataModelTypes: [any PersistentModel.Type] = [
        SDUserProfile.self,
        SDFoodEntry.self,
        SDWeightEntry.self,
        SDSavedFoodEntry.self,
        SDActivityStatus.self,
        SDDrinkEntry.self,
        SDJournalEntry.self,
        SDCycleEntry.self,
        SDSmartAlarm.self,
        SDStrengthSession.self,
        SDStrengthSet.self,
        SDCustomExercise.self,
        BiologicalAgeSnapshot.self,
        SDJournalTag.self,
        CoachThread.self,
        CoachMessage.self,
        ArtifactMessage.self,
        CoachMemory.self,
        CoachNote.self,
        CoachPlan.self,
        WorkoutArtifactModel.self,
        Biomarker.self,
        LabReport.self,
        CheckInSchedule.self,
        SDFile.self,
        SDAppleHealthObservationLedger.self,
    ]
    static let schema = Schema(userDataModelTypes)

    static let shared: ModelContainer = {
        try? FileManager.default.createDirectory(
            at: URL.applicationSupportDirectory,
            withIntermediateDirectories: true
        )
        let configuration = ModelConfiguration(schema: schema, isStoredInMemoryOnly: false)
        do {
            return try ModelContainer(for: schema, configurations: [configuration])
        } catch {
            // Health data must never be erased as an automatic recovery step.
            // Keep the on-disk store untouched and boot a temporary container
            // only so the app can present an actionable recovery screen.
            startupErrorDescription = String(describing: error)
            let recovery = ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)
            do {
                return try ModelContainer(for: schema, configurations: [recovery])
            } catch {
                fatalError("Failed to create non-destructive recovery container: \(error)")
            }
        }
    }()
}
