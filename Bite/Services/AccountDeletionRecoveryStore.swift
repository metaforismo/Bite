import Foundation

nonisolated struct PendingAccountDeletion: Codable, Sendable, Equatable {
    let idempotencyKey: String
    var jobID: String?
    var cloudCompleted: Bool
    var lastKnownStatus: String? = nil
    var errorCode: String? = nil
    var initiatingUID: String? = nil

    private enum CodingKeys: String, CodingKey {
        case idempotencyKey, jobID, cloudCompleted, lastKnownStatus, errorCode, initiatingUID
    }

    init(
        idempotencyKey: String,
        jobID: String?,
        cloudCompleted: Bool,
        lastKnownStatus: String? = nil,
        errorCode: String? = nil,
        initiatingUID: String? = nil
    ) {
        self.idempotencyKey = idempotencyKey
        self.jobID = jobID
        self.cloudCompleted = cloudCompleted
        self.lastKnownStatus = lastKnownStatus
        self.errorCode = errorCode
        self.initiatingUID = initiatingUID
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        idempotencyKey = try container.decode(String.self, forKey: .idempotencyKey)
        jobID = try container.decodeIfPresent(String.self, forKey: .jobID)
        cloudCompleted = try container.decodeIfPresent(Bool.self, forKey: .cloudCompleted) ?? false
        lastKnownStatus = try container.decodeIfPresent(String.self, forKey: .lastKnownStatus)
        errorCode = try container.decodeIfPresent(String.self, forKey: .errorCode)
        initiatingUID = try container.decodeIfPresent(String.self, forKey: .initiatingUID)
    }
}

nonisolated enum AccountDeletionRecoveryState: Equatable {
    case none
    case keyOnly
    case pending(jobID: String)
    case failed(jobID: String, errorCode: String?)
    case completed(jobID: String)
}

nonisolated enum AccountDeletionRecoveryAction: Equatable {
    case continueApp
    case signIn
    case resumeCloud
    case restartCloud
    case finishLocalCleanup
}

/// Durable local hand-off for the destructive boundary. An accepted job keeps
/// the app closed while its status is resumed; only a confirmed completed job
/// permits local erasure if Firebase has already removed the identity.
nonisolated enum AccountDeletionRecoveryStore {
    private static let key = "bite_pending_account_deletion_v1"
    private static let lock = NSLock()

    static func load(defaults: UserDefaults = .standard) -> PendingAccountDeletion? {
        lock.withLock {
            guard let data = defaults.data(forKey: key) else { return nil }
            return try? JSONDecoder().decode(PendingAccountDeletion.self, from: data)
        }
    }

    @discardableResult
    static func begin(initiatingUID: String, defaults: UserDefaults = .standard) throws -> PendingAccountDeletion {
        try lock.withLock {
            if let existing = loadUnlocked(defaults: defaults) {
                guard existing.initiatingUID == initiatingUID else {
                    throw AccountDeletionRecoveryError.identityMismatch
                }
                return existing
            }
            let pending = PendingAccountDeletion(
                idempotencyKey: "ios-deletion-\(UUID().uuidString.lowercased())",
                jobID: nil,
                cloudCompleted: false,
                lastKnownStatus: nil,
                errorCode: nil,
                initiatingUID: initiatingUID
            )
            try saveUnlocked(pending, defaults: defaults)
            return pending
        }
    }

    static func recordJob(_ id: String, defaults: UserDefaults = .standard) throws {
        try update(defaults: defaults) {
            $0.jobID = id
            $0.lastKnownStatus = "pending"
            $0.errorCode = nil
        }
    }

    static func recordCloudStatus(
        _ status: String,
        errorCode: String? = nil,
        defaults: UserDefaults = .standard
    ) throws {
        try update(defaults: defaults) {
            $0.lastKnownStatus = status
            $0.errorCode = errorCode
        }
    }

    static func markCloudCompleted(defaults: UserDefaults = .standard) throws {
        try update(defaults: defaults) {
            $0.cloudCompleted = true
            $0.lastKnownStatus = "completed"
            $0.errorCode = nil
        }
    }

    static func recoveryState(defaults: UserDefaults = .standard) -> AccountDeletionRecoveryState {
        guard let receipt = load(defaults: defaults) else { return .none }
        guard let jobID = receipt.jobID else { return .keyOnly }
        if receipt.cloudCompleted { return .completed(jobID: jobID) }
        if receipt.lastKnownStatus == "failed" || receipt.lastKnownStatus == "cancelled" {
            return .failed(jobID: jobID, errorCode: receipt.errorCode)
        }
        return .pending(jobID: jobID)
    }

    static func recoveryAction(
        currentUID: String?,
        defaults: UserDefaults = .standard
    ) -> AccountDeletionRecoveryAction {
        switch recoveryState(defaults: defaults) {
        case .none, .keyOnly:
            return .continueApp
        case .pending:
            guard let currentUID,
                  load(defaults: defaults)?.initiatingUID == currentUID else { return .signIn }
            return .resumeCloud
        case .failed:
            guard let currentUID,
                  load(defaults: defaults)?.initiatingUID == currentUID else { return .signIn }
            return .restartCloud
        case .completed:
            guard currentUID == nil || load(defaults: defaults)?.initiatingUID == currentUID else {
                return .signIn
            }
            return .finishLocalCleanup
        }
    }

    /// A terminal server job cannot make progress under the same job ID. Keep
    /// the failed receipt until the user retries, then atomically replace it
    /// with a fresh idempotency key before making another destructive request.
    @discardableResult
    static func restartAfterFailure(
        currentUID: String,
        defaults: UserDefaults = .standard
    ) throws -> PendingAccountDeletion {
        try lock.withLock {
            guard let existing = loadUnlocked(defaults: defaults),
                  let jobID = existing.jobID,
                  existing.initiatingUID == currentUID,
                  existing.lastKnownStatus == "failed" || existing.lastKnownStatus == "cancelled"
            else {
                throw AccountDeletionRecoveryError.notFailed
            }
            _ = jobID // Proves this was an accepted server job, not a key-only receipt.
            let replacement = PendingAccountDeletion(
                idempotencyKey: "ios-deletion-\(UUID().uuidString.lowercased())",
                jobID: nil,
                cloudCompleted: false,
                initiatingUID: existing.initiatingUID
            )
            try saveUnlocked(replacement, defaults: defaults)
            return replacement
        }
    }

    static func clear(defaults: UserDefaults = .standard) {
        lock.withLock { defaults.removeObject(forKey: key) }
    }

    private static func update(
        defaults: UserDefaults,
        mutate: (inout PendingAccountDeletion) -> Void
    ) throws {
        try lock.withLock {
            guard var value = loadUnlocked(defaults: defaults) else { return }
            mutate(&value)
            try saveUnlocked(value, defaults: defaults)
        }
    }

    private static func loadUnlocked(defaults: UserDefaults) -> PendingAccountDeletion? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(PendingAccountDeletion.self, from: data)
    }

    private static func saveUnlocked(
        _ value: PendingAccountDeletion,
        defaults: UserDefaults
    ) throws {
        defaults.set(try JSONEncoder().encode(value), forKey: key)
    }
}

nonisolated enum AccountDeletionRecoveryError: Error {
    case notFailed
    case identityMismatch
}
