import Foundation
import SwiftData

/// Owns the application-wide `ModelContainer` for SwiftData.
@MainActor
enum BiteModelContainer {
    struct UserDataModelRegistration {
        let name: String
        let type: any PersistentModel.Type
        let count: (ModelContext) throws -> Int

        init<T: PersistentModel>(name: String, type: T.Type) {
            self.name = name
            self.type = type
            count = { context in
                try context.fetchCount(FetchDescriptor<T>())
            }
        }
    }

    static private(set) var startupErrorDescription: String?
    /// Single source of truth for every local user-owned model. Privacy wipes
    /// consume this same list, so adding a model cannot silently omit it.
    static let userDataModels: [UserDataModelRegistration] = [
        .init(name: "user_profiles", type: SDUserProfile.self),
        .init(name: "food_entries", type: SDFoodEntry.self),
        .init(name: "weight_entries", type: SDWeightEntry.self),
        .init(name: "saved_food_entries", type: SDSavedFoodEntry.self),
        .init(name: "activity_statuses", type: SDActivityStatus.self),
        .init(name: "drink_entries", type: SDDrinkEntry.self),
        .init(name: "journal_entries", type: SDJournalEntry.self),
        .init(name: "cycle_entries", type: SDCycleEntry.self),
        .init(name: "smart_alarms", type: SDSmartAlarm.self),
        .init(name: "strength_sessions", type: SDStrengthSession.self),
        .init(name: "strength_sets", type: SDStrengthSet.self),
        .init(name: "custom_exercises", type: SDCustomExercise.self),
        .init(name: "biological_age_snapshots", type: BiologicalAgeSnapshot.self),
        .init(name: "journal_tags", type: SDJournalTag.self),
        .init(name: "coach_threads", type: CoachThread.self),
        .init(name: "coach_messages", type: CoachMessage.self),
        .init(name: "artifact_messages", type: ArtifactMessage.self),
        .init(name: "coach_memories", type: CoachMemory.self),
        .init(name: "coach_notes", type: CoachNote.self),
        .init(name: "coach_plans", type: CoachPlan.self),
        .init(name: "workout_artifacts", type: WorkoutArtifactModel.self),
        .init(name: "biomarkers", type: Biomarker.self),
        .init(name: "lab_reports", type: LabReport.self),
        .init(name: "check_in_schedules", type: CheckInSchedule.self),
        .init(name: "files", type: SDFile.self),
        .init(name: "apple_health_observation_ledger", type: SDAppleHealthObservationLedger.self),
    ]
    static let userDataModelTypes = userDataModels.map(\.type)
    static let schema = Schema(userDataModelTypes)
    private static let persistentConfiguration = ModelConfiguration(
        schema: schema,
        isStoredInMemoryOnly: false
    )

    /// The resolved configuration URL may live in the app-group container.
    /// Export must use SwiftData's actual URL rather than reconstructing it from
    /// the application sandbox.
    static var persistentStoreURL: URL { persistentConfiguration.url }

    static let shared: ModelContainer = {
        try? FileManager.default.createDirectory(
            at: URL.applicationSupportDirectory,
            withIntermediateDirectories: true
        )
        do {
            return try ModelContainer(for: schema, configurations: [persistentConfiguration])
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

    #if DEBUG
    /// Isolated store for XCUITest. CI starts from a clean checkout and must not
    /// depend on an app-group container, an existing migration, or local data.
    static let uiTesting: ModelContainer = {
        let configuration = ModelConfiguration(schema: schema, isStoredInMemoryOnly: true)
        do {
            return try ModelContainer(for: schema, configurations: [configuration])
        } catch {
            fatalError("Failed to create the in-memory UI-test container: \(error)")
        }
    }()
    #endif
}
