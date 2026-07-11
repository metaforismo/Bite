import Foundation
import SQLite3
import SwiftData

nonisolated struct LocalPrivacyArchiveManifest: Codable, Sendable {
    static let format = "bite-local-privacy-archive"
    static let version = 2

    struct Namespace: Codable, Sendable {
        let included: Bool
        let entryPaths: [String]
        let reason: String?
    }

    let format: String
    let version: Int
    let generatedAt: Date
    /// Informational counts captured immediately before the SQLite online backup.
    let preSnapshotModelCounts: [String: Int]
    let namespaces: [String: Namespace]
    let entries: [PrivacyArchiveEntryMetadata]
}

enum LocalPrivacyArchiveError: LocalizedError {
    case persistentStoreMissing(URL)
    case settingsEncodingFailed
    case sqliteSnapshotFailed(String)
    case noArchiveEntries

    var errorDescription: String? {
        switch self {
        case .persistentStoreMissing:
            "Bite couldn't find the local health database. Nothing was exported."
        case .settingsEncodingFailed:
            "Bite couldn't encode local settings. Nothing was exported."
        case .sqliteSnapshotFailed:
            "Bite couldn't create a consistent health database snapshot. Nothing was exported."
        case .noArchiveEntries:
            "Bite couldn't collect any local archive entries. Nothing was exported."
        }
    }
}

@MainActor
final class LocalPrivacyArchiveService {
    static let shared = LocalPrivacyArchiveService()

    private let defaults: UserDefaults
    private let context: ModelContext
    private let storeURL: URL
    private let photosURL: URL
    private let appGroupSnapshotURL: URL?
    private let now: () -> Date

    init(
        fileManager _: FileManager = .default,
        defaults: UserDefaults = .standard,
        context: ModelContext = BiteModelContainer.shared.mainContext,
        storeURL: URL = BiteModelContainer.persistentStoreURL,
        photosURL: URL = PhotoStorageService.shared.archiveDirectoryURL,
        appGroupSnapshotURL: URL? = BiteWidgetSnapshot.sharedURL(),
        now: @escaping () -> Date = Date.init
    ) {
        self.defaults = defaults
        self.context = context
        self.storeURL = storeURL
        self.photosURL = photosURL
        self.appGroupSnapshotURL = appGroupSnapshotURL
        self.now = now
    }

    /// Creates a standard tar archive incrementally. SQLite's online-backup
    /// API produces one consistent database image even while the live store
    /// uses WAL; raw WAL/SHM files are never copied independently.
    func generate() async throws -> URL {
        await AppleHealthSyncService.shared.beginDataEraseBarrier()
        defer { AppleHealthSyncService.shared.endDataEraseBarrier() }
        if context.hasChanges { try context.save() }
        let counts = try modelCounts()
        let settings = try encodedSettings()
        let generatedAt = now()
        let storeURL = self.storeURL
        let photosURL = self.photosURL
        let widgetURL = self.appGroupSnapshotURL

        return try await Task.detached(priority: .userInitiated) {
            let fileManager = FileManager.default
            guard fileManager.fileExists(atPath: storeURL.path) else {
                throw LocalPrivacyArchiveError.persistentStoreMissing(storeURL)
            }
            let destination = Self.uniqueTemporaryURL(now: generatedAt)
            let snapshot = fileManager.temporaryDirectory.appendingPathComponent(
                "bite-sqlite-snapshot-\(UUID().uuidString.lowercased()).store"
            )
            defer { try? fileManager.removeItem(at: snapshot) }
            do {
                try Self.createSQLiteSnapshot(source: storeURL, destination: snapshot)
                let writer = try PrivacyTarWriter(destination: destination)
                var entries: [PrivacyArchiveEntryMetadata] = []
                entries.append(try writer.append(
                    path: "local/swiftdata/default.store",
                    mediaType: "application/vnd.sqlite3",
                    fileURL: snapshot
                ))
                if fileManager.fileExists(atPath: photosURL.path) {
                    let photos = try fileManager.contentsOfDirectory(
                        at: photosURL,
                        includingPropertiesForKeys: [.isRegularFileKey],
                        options: [.skipsHiddenFiles]
                    )
                    for photo in photos.sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                    where try photo.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                        entries.append(try writer.append(
                            path: "local/food-photos/\(photo.lastPathComponent)",
                            mediaType: Self.mediaType(for: photo),
                            fileURL: photo
                        ))
                    }
                }
                entries.append(try writer.append(
                    path: "local/settings/user-defaults.plist",
                    mediaType: "application/x-plist",
                    data: settings
                ))
                if let widgetURL, fileManager.fileExists(atPath: widgetURL.path) {
                    entries.append(try writer.append(
                        path: "local/app-group/\(widgetURL.lastPathComponent)",
                        mediaType: "application/json",
                        fileURL: widgetURL
                    ))
                }
                guard !entries.isEmpty else { throw LocalPrivacyArchiveError.noArchiveEntries }
                let manifest = LocalPrivacyArchiveManifest(
                    format: LocalPrivacyArchiveManifest.format,
                    version: LocalPrivacyArchiveManifest.version,
                    generatedAt: generatedAt,
                    preSnapshotModelCounts: counts,
                    namespaces: [
                        "local": .init(included: true, entryPaths: entries.map(\.path), reason: nil),
                        "cloud": .init(
                            included: false,
                            entryPaths: [],
                            reason: "Authenticated cloud account export is a separate operation and is not included in this local archive."
                        ),
                    ],
                    entries: entries
                )
                let encoder = JSONEncoder()
                encoder.dateEncodingStrategy = .iso8601
                encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
                _ = try writer.append(
                    path: "manifest.json",
                    mediaType: "application/json",
                    data: try encoder.encode(manifest)
                )
                try writer.finalize()
                try fileManager.setAttributes(
                    [.protectionKey: FileProtectionType.complete],
                    ofItemAtPath: destination.path
                )
                return destination
            } catch {
                try? fileManager.removeItem(at: destination)
                throw error
            }
        }.value
    }

    nonisolated static func uniqueTemporaryURL(now: Date) -> URL {
        let timestamp = ISO8601DateFormatter().string(from: now)
            .replacingOccurrences(of: ":", with: "-")
        return FileManager.default.temporaryDirectory.appendingPathComponent(
            "bite-local-privacy-\(timestamp)-\(UUID().uuidString).tar"
        )
    }

    nonisolated static func removeTemporaryArchives() throws {
        let urls = try FileManager.default.contentsOfDirectory(
            at: FileManager.default.temporaryDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        )
        for url in urls where
            url.lastPathComponent.hasPrefix("bite-local-privacy-") ||
            url.lastPathComponent.hasPrefix("bite-sqlite-snapshot-") {
            try FileManager.default.removeItem(at: url)
        }
    }

    private func encodedSettings() throws -> Data {
        let meaningful = defaults.dictionaryRepresentation().filter { key, _ in
            key.hasPrefix("bite_") || key == "onboardingDraft"
        }
        guard PropertyListSerialization.propertyList(meaningful, isValidFor: .xml) else {
            throw LocalPrivacyArchiveError.settingsEncodingFailed
        }
        do {
            return try PropertyListSerialization.data(
                fromPropertyList: meaningful,
                format: .xml,
                options: 0
            )
        } catch {
            throw LocalPrivacyArchiveError.settingsEncodingFailed
        }
    }

    private func modelCounts() throws -> [String: Int] {
        var result: [String: Int] = [:]
        for registration in BiteModelContainer.userDataModels {
            result[registration.name] = try registration.count(context)
        }
        return result
    }

    private nonisolated static func createSQLiteSnapshot(
        source: URL,
        destination: URL
    ) throws {
        var sourceDB: OpaquePointer?
        var destinationDB: OpaquePointer?
        guard sqlite3_open_v2(source.path, &sourceDB, SQLITE_OPEN_READONLY, nil) == SQLITE_OK,
              let sourceDB else {
            throw LocalPrivacyArchiveError.sqliteSnapshotFailed("source_open")
        }
        defer { sqlite3_close(sourceDB) }
        guard sqlite3_open_v2(
            destination.path,
            &destinationDB,
            SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE,
            nil
        ) == SQLITE_OK, let destinationDB else {
            throw LocalPrivacyArchiveError.sqliteSnapshotFailed("destination_open")
        }
        defer { sqlite3_close(destinationDB) }
        guard let backup = sqlite3_backup_init(destinationDB, "main", sourceDB, "main") else {
            throw LocalPrivacyArchiveError.sqliteSnapshotFailed("backup_init")
        }
        let result = sqlite3_backup_step(backup, -1)
        let finish = sqlite3_backup_finish(backup)
        guard result == SQLITE_DONE, finish == SQLITE_OK else {
            throw LocalPrivacyArchiveError.sqliteSnapshotFailed("backup_step")
        }
    }

    private nonisolated static func mediaType(for url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "jpg", "jpeg": "image/jpeg"
        case "png": "image/png"
        case "heic": "image/heic"
        default: "application/octet-stream"
        }
    }
}
