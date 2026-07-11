import Foundation
import SQLite3
import SwiftData
import Testing
@testable import Bite

struct LocalPrivacyArchiveTests {
    @Test func accountDeletionRecoveryReceiptSurvivesRelaunchBoundaries() throws {
        let suite = "account-deletion-recovery-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = try AccountDeletionRecoveryStore.begin(initiatingUID: "uid-a", defaults: defaults)
        let replay = try AccountDeletionRecoveryStore.begin(initiatingUID: "uid-a", defaults: defaults)
        #expect(first.idempotencyKey == replay.idempotencyKey)
        #expect(replay.jobID == nil)
        try AccountDeletionRecoveryStore.recordJob("job-123", defaults: defaults)
        try AccountDeletionRecoveryStore.markCloudCompleted(defaults: defaults)
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults) == .init(
            idempotencyKey: first.idempotencyKey,
            jobID: "job-123",
            cloudCompleted: true,
            lastKnownStatus: "completed",
            errorCode: nil,
            initiatingUID: "uid-a"
        ))
        AccountDeletionRecoveryStore.clear(defaults: defaults)
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults) == nil)
    }

    @Test func accountDeletionRecoveryStatesNeverConfuseAcceptanceWithCompletion() throws {
        let suite = "account-deletion-recovery-states-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(AccountDeletionRecoveryStore.recoveryState(defaults: defaults) == .none)
        _ = try AccountDeletionRecoveryStore.begin(initiatingUID: "uid-a", defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryState(defaults: defaults) == .keyOnly)

        try AccountDeletionRecoveryStore.recordJob("job-pending", defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryState(defaults: defaults) == .pending(jobID: "job-pending"))
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults)?.cloudCompleted == false)

        try AccountDeletionRecoveryStore.recordCloudStatus(
            "failed", errorCode: "google_revoke_failed", defaults: defaults
        )
        #expect(AccountDeletionRecoveryStore.recoveryState(defaults: defaults) == .failed(
            jobID: "job-pending", errorCode: "google_revoke_failed"
        ))
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults)?.cloudCompleted == false)

        try AccountDeletionRecoveryStore.markCloudCompleted(defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryState(defaults: defaults) == .completed(jobID: "job-pending"))
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults)?.cloudCompleted == true)
    }

    @Test func accountDeletionRecoveryActionsRemainReachableAndStateSpecific() throws {
        let suite = "account-deletion-recovery-actions-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        _ = try AccountDeletionRecoveryStore.begin(initiatingUID: "uid-a", defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: nil, defaults: defaults) == .continueApp)

        try AccountDeletionRecoveryStore.recordJob("job-1", defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: nil, defaults: defaults) == .signIn)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-a", defaults: defaults) == .resumeCloud)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-b", defaults: defaults) == .signIn)

        try AccountDeletionRecoveryStore.recordCloudStatus("failed", errorCode: "retryable", defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: nil, defaults: defaults) == .signIn)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-a", defaults: defaults) == .restartCloud)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-b", defaults: defaults) == .signIn)
        let failedKey = try #require(AccountDeletionRecoveryStore.load(defaults: defaults)?.idempotencyKey)
        #expect(throws: AccountDeletionRecoveryError.self) {
            _ = try AccountDeletionRecoveryStore.begin(initiatingUID: "uid-b", defaults: defaults)
        }
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults)?.idempotencyKey == failedKey)
        #expect(throws: AccountDeletionRecoveryError.self) {
            _ = try AccountDeletionRecoveryStore.restartAfterFailure(currentUID: "uid-b", defaults: defaults)
        }
        #expect(AccountDeletionRecoveryStore.load(defaults: defaults)?.idempotencyKey == failedKey)
        let replacement = try AccountDeletionRecoveryStore.restartAfterFailure(currentUID: "uid-a", defaults: defaults)
        #expect(replacement.idempotencyKey != failedKey)
        #expect(replacement.jobID == nil)
        #expect(replacement.initiatingUID == "uid-a")
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-a", defaults: defaults) == .continueApp)

        try AccountDeletionRecoveryStore.recordJob("job-2", defaults: defaults)
        try AccountDeletionRecoveryStore.markCloudCompleted(defaults: defaults)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: nil, defaults: defaults) == .finishLocalCleanup)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-a", defaults: defaults) == .finishLocalCleanup)
        #expect(AccountDeletionRecoveryStore.recoveryAction(currentUID: "uid-b", defaults: defaults) == .signIn)
    }

    @MainActor
    @Test func registryCoversEveryCurrentSwiftDataModelExactlyOnce() {
        let registrations = BiteModelContainer.userDataModels
        let names = registrations.map(\.name)
        let typeNames = registrations.map { String(reflecting: $0.type) }

        #expect(registrations.count == 26)
        #expect(Set(names).count == 26)
        #expect(Set(typeNames).count == 26)
        #expect(Set(names) == [
            "user_profiles", "food_entries", "weight_entries", "saved_food_entries",
            "activity_statuses", "drink_entries", "journal_entries", "cycle_entries",
            "smart_alarms", "strength_sessions", "strength_sets", "custom_exercises",
            "biological_age_snapshots", "journal_tags", "coach_threads", "coach_messages",
            "artifact_messages", "coach_memories", "coach_notes", "coach_plans",
            "workout_artifacts", "biomarkers", "lab_reports", "check_in_schedules",
            "files", "apple_health_observation_ledger",
        ])
    }

    @Test func tarWriterStreamsBytesAndRecordsChecksum() throws {
        let source = Data("Bite privacy archive\n".utf8)
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("privacy-tar-test-\(UUID().uuidString).tar")
        defer { try? FileManager.default.removeItem(at: url) }
        let writer = try PrivacyTarWriter(destination: url)
        let entry = try writer.append(path: "local/test.txt", mediaType: "text/plain", data: source)
        try writer.finalize()
        #expect(entry.sha256 == "2a97ae7157a5d86edcc0f92bda1a7705051e0cf24062cc1a758a9a1b86ffe77c")
        #expect(entry.byteCount == source.count)
        #expect(try tarEntries(at: url)["local/test.txt"] == source)
    }

    @Test func tarWriterRejectsUnrepresentablePaths() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("privacy-tar-path-test-\(UUID().uuidString).tar")
        defer { try? FileManager.default.removeItem(at: url) }
        let writer = try PrivacyTarWriter(destination: url)
        #expect(throws: (any Error).self) {
            _ = try writer.append(path: String(repeating: "x", count: 101), mediaType: "text/plain", data: Data())
        }
    }

    @MainActor
    @Test func temporaryArchiveNamesAreUnique() {
        let date = Date(timeIntervalSince1970: 1_750_000_000)
        let first = LocalPrivacyArchiveService.uniqueTemporaryURL(now: date)
        let second = LocalPrivacyArchiveService.uniqueTemporaryURL(now: date)

        #expect(first != second)
        #expect(first.lastPathComponent.hasPrefix("bite-local-privacy-"))
        #expect(first.pathExtension == "tar")
    }

    @MainActor
    @Test func generatedArchiveDeclaresLocalAndCloudNamespacesAndAllModelCounts() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("privacy-archive-test-\(UUID().uuidString)", isDirectory: true)
        let photos = root.appendingPathComponent("photos", isDirectory: true)
        let store = root.appendingPathComponent("default.store")
        let widget = root.appendingPathComponent("today_snapshot.json")
        try FileManager.default.createDirectory(at: photos, withIntermediateDirectories: true)
        var database: OpaquePointer?
        #expect(sqlite3_open(store.path, &database) == SQLITE_OK)
        #expect(sqlite3_exec(database, "CREATE TABLE sample(id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample(value) VALUES ('ok');", nil, nil, nil) == SQLITE_OK)
        sqlite3_close(database)
        try Data([0xff, 0xd8, 0xff, 0xd9]).write(to: photos.appendingPathComponent("meal.jpg"))
        try Data("{}".utf8).write(to: widget)
        defer { try? FileManager.default.removeItem(at: root) }

        let config = ModelConfiguration(schema: BiteModelContainer.schema, isStoredInMemoryOnly: true)
        let container = try ModelContainer(for: BiteModelContainer.schema, configurations: [config])
        container.mainContext.insert(SDUserProfile(profile: .default))

        let suiteName = "privacy-archive-test-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defaults.set(true, forKey: "bite_test_setting")
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let service = LocalPrivacyArchiveService(
            defaults: defaults,
            context: container.mainContext,
            storeURL: store,
            photosURL: photos,
            appGroupSnapshotURL: widget,
            now: { Date(timeIntervalSince1970: 1_750_000_000) }
        )
        let archiveURL = try await service.generate()
        defer { try? FileManager.default.removeItem(at: archiveURL) }
        let tar = try tarEntries(at: archiveURL)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let manifest = try decoder.decode(
            LocalPrivacyArchiveManifest.self,
            from: try #require(tar["manifest.json"])
        )
        #expect(manifest.preSnapshotModelCounts.count == 26)
        #expect(manifest.preSnapshotModelCounts["user_profiles"] == 1)
        #expect(manifest.namespaces["local"]?.included == true)
        #expect(manifest.namespaces["cloud"]?.included == false)
        #expect(manifest.namespaces["cloud"]?.reason?.isEmpty == false)
        #expect(tar["local/food-photos/meal.jpg"] != nil)
        #expect(tar["local/settings/user-defaults.plist"] != nil)
        #expect(tar["local/app-group/today_snapshot.json"] != nil)
        #expect(tar["local/swiftdata/default.store"] != nil)
    }

    private func tarEntries(at url: URL) throws -> [String: Data] {
        let data = try Data(contentsOf: url)
        var offset = 0
        var result: [String: Data] = [:]
        while offset + 512 <= data.count {
            let header = data[offset..<(offset + 512)]
            if header.allSatisfy({ $0 == 0 }) { break }
            let nameBytes = header.prefix(100).prefix { $0 != 0 }
            let name = String(decoding: nameBytes, as: UTF8.self)
            let sizeBytes = header.dropFirst(124).prefix(12).prefix { $0 != 0 && $0 != 0x20 }
            let size = Int(String(decoding: sizeBytes, as: UTF8.self), radix: 8) ?? 0
            let start = offset + 512
            result[name] = data.subdata(in: start..<(start + size))
            offset = start + ((size + 511) / 512) * 512
        }
        return result
    }
}
