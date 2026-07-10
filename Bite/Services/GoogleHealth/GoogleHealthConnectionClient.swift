import Foundation

nonisolated enum GoogleHealthConnectionStatus: String, Decodable, Sendable {
    case disconnected
    case connected
    case reauthorizationRequired = "reauthorization_required"
    case revocationPending = "revocation_pending"
    case unknown

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        self = Self(rawValue: (try? container.decode(String.self)) ?? "") ?? .unknown
    }
}

nonisolated struct GoogleHealthAuthorizationSessionDTO: Decodable, Equatable, Sendable {
    let authorizationURL: URL
    let attemptID: String
    let expiresAt: Int64

    var expirationDate: Date {
        Date(timeIntervalSince1970: TimeInterval(expiresAt) / 1_000)
    }
}

nonisolated struct GoogleHealthConnectionDTO: Decodable, Equatable, Sendable {
    let status: GoogleHealthConnectionStatus
    let connectedAt: Int64?
    let lastSyncAt: Int64?
    let grantedScopes: [String]
    let missingScopes: [String]
    let errorCode: String?

    var connectedDate: Date? {
        connectedAt.map { Date(timeIntervalSince1970: TimeInterval($0) / 1_000) }
    }

    var lastSyncDate: Date? {
        lastSyncAt.map { Date(timeIntervalSince1970: TimeInterval($0) / 1_000) }
    }
}

nonisolated struct GoogleHealthDisconnectDTO: Decodable, Equatable, Sendable {
    let status: GoogleHealthConnectionStatus
    let deletedImportedData: Bool
    let googleRevocationConfirmed: Bool
}

nonisolated struct GoogleHealthConnectionClient: Sendable {
    var fetchStatus: @Sendable () async throws -> GoogleHealthConnectionDTO
    var createAuthorizationSession: @Sendable () async throws -> GoogleHealthAuthorizationSessionDTO
    var disconnect: @Sendable (_ deleteImportedData: Bool) async throws -> GoogleHealthDisconnectDTO

    static func live(api: BiteAPIClient) -> Self {
        Self(
            fetchStatus: {
                try await api.get("/v1/integrations/google-health")
            },
            createAuthorizationSession: {
                try await api.postEmpty("/v1/integrations/google-health/authorization-sessions")
            },
            disconnect: { deleteImportedData in
                try await api.delete(
                    "/v1/integrations/google-health",
                    queryItems: [
                        URLQueryItem(
                            name: "deleteImportedData",
                            value: deleteImportedData ? "true" : "false"
                        )
                    ]
                )
            }
        )
    }
}
