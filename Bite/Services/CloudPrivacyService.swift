import CryptoKit
import Foundation

nonisolated struct PrivacyJobDTO: Decodable, Sendable {
    let id: String
    let kind: String
    let status: String
    let stage: String
    let requestedAt: Int64
    let completedAt: Int64?
    let errorCode: String?
    let archiveExpiresAt: Int64?
}

nonisolated struct CloudPrivacyArchiveManifest: Codable, Sendable {
    static let format = "bite-cloud-privacy-archive"
    static let version = 1

    let format: String
    let version: Int
    let generatedAt: Date
    let sourceJobID: String
    let entries: [PrivacyArchiveEntryMetadata]
}

enum CloudPrivacyError: LocalizedError {
    case jobFailed(String)
    case timedOut
    case invalidManifest
    case integrityFailure(String)

    var errorDescription: String? {
        switch self {
        case .jobFailed(let code): "The cloud privacy operation failed (\(code)). You can retry safely."
        case .timedOut: "The cloud privacy operation is still running. Please try again shortly."
        case .invalidManifest: "Bite received an invalid cloud archive manifest. Nothing was shared."
        case .integrityFailure(let path): "Cloud archive verification failed for \(path). Nothing was shared."
        }
    }
}

actor CloudPrivacyService {
    @MainActor static let shared = CloudPrivacyService(
        api: BiteAPIClient(auth: AuthService.shared)
    )

    private struct Manifest: Decodable {
        struct Entry: Decodable {
            let id: String
            let kind: String
            let logicalName: String
            let sha256: String
            let sizeBytes: Int
        }
        let format: String
        let formatVersion: Int
        let entries: [Entry]
    }

    private let api: BiteAPIClient

    init(api: BiteAPIClient) {
        self.api = api
    }

    func generateCloudArchive() async throws -> URL {
        let key = "ios-export-\(UUID().uuidString.lowercased())"
        var job: PrivacyJobDTO = try await api.postIdempotent(
            "/v1/privacy/exports", key: key
        )
        job = try await awaitCompletion(job: job, path: "/v1/privacy/exports/\(job.id)")
        let manifestData = try await api.getData("/v1/privacy/exports/\(job.id)/manifest")
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        guard let manifest = try? decoder.decode(Manifest.self, from: manifestData),
              manifest.format == "com.bite.privacy-export",
              manifest.formatVersion == 1 else {
            throw CloudPrivacyError.invalidManifest
        }

        let url = FileManager.default.temporaryDirectory.appendingPathComponent(
            "bite-cloud-privacy-\(UUID().uuidString.lowercased()).tar"
        )
        do {
            let writer = try PrivacyTarWriter(destination: url)
            var entries: [PrivacyArchiveEntryMetadata] = []
            entries.append(try writer.append(
                path: "cloud/source-manifest.json",
                mediaType: "application/json",
                data: manifestData
            ))
            for item in manifest.entries {
                // Only one bounded entry is resident at a time; it is verified
                // before being streamed into the tar file and then released.
                let data = try await api.getData(
                    "/v1/privacy/exports/\(job.id)/entries/\(item.id)"
                )
                let digest = SHA256.hash(data: data)
                    .map { String(format: "%02x", $0) }.joined()
                guard data.count == item.sizeBytes, digest == item.sha256 else {
                    throw CloudPrivacyError.integrityFailure(item.logicalName)
                }
                entries.append(try writer.append(
                    path: item.logicalName,
                    mediaType: item.kind == "d1_table" ? "application/json" : "application/octet-stream",
                    data: data
                ))
            }
            let bundleManifest = CloudPrivacyArchiveManifest(
                format: CloudPrivacyArchiveManifest.format,
                version: CloudPrivacyArchiveManifest.version,
                generatedAt: .now,
                sourceJobID: job.id,
                entries: entries
            )
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            _ = try writer.append(
                path: "manifest.json",
                mediaType: "application/json",
                data: try encoder.encode(bundleManifest)
            )
            try writer.finalize()
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.complete],
                ofItemAtPath: url.path
            )
            return url
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    func deleteAccount(currentUID: String) async throws {
        var pending = try AccountDeletionRecoveryStore.begin(initiatingUID: currentUID)
        guard pending.initiatingUID == currentUID else {
            throw AccountDeletionRecoveryError.identityMismatch
        }
        var job: PrivacyJobDTO
        if let jobID = pending.jobID {
            job = try await api.get("/v1/privacy/account-deletions/\(jobID)")
        } else {
            job = try await api.postIdempotent(
                "/v1/privacy/account-deletions", key: pending.idempotencyKey
            )
            try AccountDeletionRecoveryStore.recordJob(job.id)
            pending.jobID = job.id
        }
        try AccountDeletionRecoveryStore.recordCloudStatus(job.status, errorCode: job.errorCode)
        job = try await awaitCompletion(
            job: job,
            path: "/v1/privacy/account-deletions/\(job.id)",
            timeoutSeconds: 15 * 60,
            onUpdate: { job in
                try AccountDeletionRecoveryStore.recordCloudStatus(
                    job.status,
                    errorCode: job.errorCode
                )
            }
        )
        guard job.status == "completed" else {
            throw CloudPrivacyError.jobFailed(job.errorCode ?? "not_completed")
        }
        try AccountDeletionRecoveryStore.markCloudCompleted()
    }

    private func awaitCompletion(
        job initial: PrivacyJobDTO,
        path: String,
        timeoutSeconds: Int = 10 * 60,
        onUpdate: ((PrivacyJobDTO) throws -> Void)? = nil
    ) async throws -> PrivacyJobDTO {
        var job = initial
        let deadline = ContinuousClock.now.advanced(by: .seconds(timeoutSeconds))
        while ContinuousClock.now < deadline {
            if job.status == "completed" { return job }
            if job.status == "failed" || job.status == "cancelled" {
                throw CloudPrivacyError.jobFailed(job.errorCode ?? job.status)
            }
            try await Task.sleep(for: .milliseconds(750))
            job = try await api.get(path)
            try onUpdate?(job)
        }
        throw CloudPrivacyError.timedOut
    }

    nonisolated static func removeTemporaryArchives() throws {
        for url in try FileManager.default.contentsOfDirectory(
            at: FileManager.default.temporaryDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) where url.lastPathComponent.hasPrefix("bite-cloud-privacy-") {
            try FileManager.default.removeItem(at: url)
        }
    }
}
